import type * as T from "@vanr/contract";
import {
  COMMAND_APPROVAL_MODES,
  COMMAND_RULE_ACTIONS,
  COMMAND_RULE_KINDS,
  COMMAND_RULES_MAX,
  can,
} from "@vanr/contract";
import type { FilesReply } from "../../../dev/fake-files.ts";
import type { FakeServer } from "../../../dev/fake-server.ts";

type Handler = (params: Record<string, unknown>, session: string | undefined, raw?: unknown) => FilesReply;
type Scope = { userId: string; role: T.Role };
type Access = { admin: boolean; member: boolean; manage: boolean };

export const WORKSPACE = "workspace_birchwood";
const AT = "2026-11-10T09:00:00.000Z";

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

const sector = (fields: Partial<T.Sector> & Pick<T.Sector, "id" | "name" | "slug">): T.Sector => ({
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: AT,
  description: "",
  executionProfile: {},
  pausedAt: null,
  pausedReason: null,
  policy: {},
  status: "active",
  updatedAt: AT,
  ...fields,
});

const page = (
  fields: Partial<T.WikiPageSummary> & Pick<T.WikiPageSummary, "slug" | "title">,
): T.WikiPageSummary => ({
  agentEdits: "direct",
  altTitles: [],
  docKind: "doc",
  docStatus: "draft",
  officialVersion: fields.docStatus === "official" ? (fields.version ?? 1) : null,
  excerpt: "",
  folder: "",
  locked: false,
  pinned: false,
  props: {},
  restricted: false,
  sectorId: null,
  sourceType: null,
  tags: [],
  updatedAt: AT,
  updatedBy: { type: "person", id: "usr_ana" },
  version: 1,
  ...fields,
});

const process = (fields: Partial<T.Process> & Pick<T.Process, "id" | "name" | "sectorId">): T.Process => ({
  createdAt: AT,
  createdBy: "usr_ana",
  description: "",
  draftSpec: null,
  pausedReason: null,
  status: "active",
  updatedAt: AT,
  version: 1,
  ...fields,
});

const decision = (
  fields: Partial<T.DecisionItem> & Pick<T.DecisionItem, "id" | "title" | "kind">,
): T.DecisionItem => ({
  approvalId: null,
  createdAt: AT,
  createdBy: null,
  dueAt: null,
  effect: null,
  payload: {},
  processRunId: null,
  resolution: null,
  resolvedAt: null,
  resolvedBy: null,
  sectorId: "sec_print",
  status: "pending",
  subjectId: null,
  subjectKind: null,
  summary: "",
  updatedAt: AT,
  ...fields,
});

const run = (
  fields: Partial<T.ProcessRun> & Pick<T.ProcessRun, "id" | "processId" | "sectorId" | "status">,
): T.ProcessRun => ({
  costUsd: 0,
  createdAt: AT,
  error: null,
  errorCode: null,
  finishedAt: null,
  input: {},
  mode: "live",
  output: null,
  routineId: null,
  startedAt: AT,
  startedBy: null,
  trigger: "manual",
  version: 1,
  wait: null,
  wouldDo: null,
  ...fields,
});

export class FakeSectors {
  sectors: T.Sector[] = [
    sector({
      id: "sec_print",
      name: "Print",
      slug: "print",
      description: "Print jobs for the shops",
      budgetPerMonthUsd: 200,
    }),
    sector({
      id: "sec_support",
      name: "Support",
      slug: "support",
      description: "Answers to the shops",
      status: "paused",
      pausedAt: AT,
      pausedReason: "Refund storm",
    }),
    sector({ id: "sec_shipping", name: "Shipping", slug: "shipping" }),
    sector({ id: "sec_wholesale", name: "Wholesale", slug: "wholesale", archivedAt: AT }),
  ];
  /** The sectors that ran, spent or decided something: never deleted. */
  history = new Set(["sec_print", "sec_support"]);
  members: T.SectorMember[] = [
    { sectorId: "sec_print", userId: "usr_iris", role: "lead", createdAt: AT },
    { sectorId: "sec_print", userId: "usr_jonas", role: "member", createdAt: AT },
  ];
  grants: T.SectorGrant[] = [
    {
      id: "grt_ledger",
      sectorId: "sec_print",
      resourceKind: "data_source",
      resourceId: "dbc_ledger",
      mode: "use",
      createdAt: AT,
      createdBy: "usr_ana",
      revokedAt: null,
    },
  ];
  budgets = new Map<string, Omit<T.SectorBudgetStatus, "sectorId">>([
    [
      "sec_print",
      { limitUsd: 200, spentUsd: 50, reservedUsd: 10, remainingUsd: 140, paused: false, period: "2026-11" },
    ],
  ]);
  coverage = new Map<string, Omit<T.KnowledgeCoverage, "sectorId" | "window">>([
    ["sec_print/7d", { automatic: 6, blocked: 2, gaps: 2, total: 10 }],
    ["sec_print/30d", { automatic: 30, blocked: 5, gaps: 5, total: 40 }],
  ]);
  processes: T.Process[] = [
    process({ id: "proc_refunds", name: "Refund requests", sectorId: "sec_print", version: 3 }),
    process({ id: "proc_quotes", name: "Quotes", sectorId: "sec_print", status: "draft", version: null }),
    process({ id: "proc_tickets", name: "Ticket triage", sectorId: "sec_support" }),
  ];
  decisions: T.DecisionItem[] = [
    decision({
      id: "dec_card",
      title: "Can we print on recycled card?",
      kind: "knowledge_gap",
      summary: "No page says which card stock is allowed.",
    }),
    decision({
      id: "dec_invoices",
      title: "Send the invoice batch",
      kind: "action_approval",
      status: "resolved",
      resolution: { choice: "approve", note: null },
      resolvedAt: AT,
      resolvedBy: "usr_ana",
    }),
    decision({
      id: "dec_other",
      title: "Refund over the limit",
      kind: "action_approval",
      sectorId: "sec_support",
    }),
  ];
  runs: T.ProcessRun[] = [
    run({
      id: "prun_refund",
      processId: "proc_refunds",
      sectorId: "sec_print",
      status: "waiting",
      wait: { kind: "decision", decisionItemId: "dec_card", stepId: "ask", until: null },
    }),
  ];
  pages: T.WikiPageSummary[] = [
    page({
      slug: "paper-suppliers",
      title: "Paper suppliers",
      sectorId: "sec_print",
      excerpt: "Who we buy from.",
    }),
    page({
      slug: "discount-policy",
      title: "Discount policy",
      sectorId: "sec_print",
      docKind: "policy",
      docStatus: "official",
    }),
    page({ slug: "refund-faq", title: "Refund FAQ", sectorId: "sec_support", docKind: "faq_external" }),
  ];

  bases: T.BaseSummary[] = [
    {
      id: "base_stock",
      createdBy: { type: "person", id: "usr_ana" },
      icon: null,
      kind: "database",
      page: { slug: "paper-suppliers", title: "Paper suppliers" },
      rowCount: 42,
      sectorId: null,
      tableId: "tbl_stock",
      title: "Paper stock",
      updatedAt: AT,
    },
  ];

  constructor(private readonly server: FakeServer) {
    const operations: unknown = Reflect.get(server, "fileOperations");
    if (typeof operations !== "object" || operations === null) throw new Error("the fake server changed");
    const own = operations as Record<string, Handler>;
    const wiki = own.listWikiPages;
    Object.assign(own, this.operations());
    own.listWikiPages = (params, session, raw) => {
      const answer = wiki?.(params, session, raw) ?? reply(200, { pages: [] });
      if (answer.status !== 200) return answer;
      const body = answer.body as { pages: T.WikiPageSummary[] };
      return reply(200, { pages: [...body.pages, ...this.pages] });
    };
    const bases = own.listBases;
    own.listBases = (params, session, raw) => {
      const answer = bases?.(params, session, raw) ?? reply(200, { bases: [] });
      if (answer.status !== 200) return answer;
      const body = answer.body as { bases: T.BaseSummary[] };
      return reply(200, { bases: [...body.bases, ...this.bases] });
    };
  }

  private scope(session: string | undefined): Scope | FilesReply {
    const user = this.server.userOf(session);
    if (user === undefined) return fail(401, "unauthorized", "Sign in");
    const member = this.server.state.members.find(
      (each) => each.workspaceId === WORKSPACE && each.userId === user.id,
    );
    if (member === undefined) return fail(404, "not_found", "Workspace not found");
    return { userId: user.id, role: member.role };
  }

  private access(scope: Scope, sectorId: string): Access {
    const admin = can(scope.role, "configure");
    const mine = this.members.find((each) => each.sectorId === sectorId && each.userId === scope.userId);
    return { admin, member: admin || mine !== undefined, manage: admin || mine?.role === "lead" };
  }

  private grantable(kind: T.SectorGrantKind, id: string): boolean {
    if (kind !== "runner" && kind !== "runner_folder") return id !== "";
    const at = id.indexOf(":");
    const runnerId = kind === "runner" ? id : at > 0 ? id.slice(0, at) : "";
    const runner = this.server.runnerWork.runners.find(
      (each) => each.workspaceId === WORKSPACE && each.id === runnerId && each.revokedAt === null,
    );
    if (runner === undefined) return false;
    return kind === "runner" || runner.access.folders.some((folder) => folder.path === id.slice(at + 1));
  }

  /**
   * The profile a write leaves, as `nextProfile` on the server: model, fast model, effort and tokens are replaced as
   * sent; the credential, runner and concurrency limit are an admin's (403 otherwise), kept when left out, cleared
   * by null, and credential/runner are refused unless a live grant of the sector lets it use them (400
   * `sector.not_granted`).
   */
  private profile(
    row: T.Sector,
    asked: T.SectorExecutionProfile,
    admin: boolean,
  ): T.SectorExecutionProfile | FilesReply {
    const { credentialId, runnerId, maxConcurrency, ...rest } = asked;
    if ((credentialId !== undefined || runnerId !== undefined || maxConcurrency !== undefined) && !admin)
      return fail(403, "forbidden", "Only an admin sets a sector's credential, runner and concurrency limit");
    if (
      maxConcurrency !== undefined &&
      maxConcurrency !== null &&
      (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 50)
    )
      return fail(400, "invalid_request", "maxConcurrency must be an integer between 1 and 50");
    const uses = (kind: "credential" | "runner", id: string) =>
      this.grants.some(
        (each) =>
          each.sectorId === row.id &&
          each.resourceKind === kind &&
          each.resourceId === id &&
          each.revokedAt === null &&
          each.mode !== "read",
      );
    for (const [kind, id] of [
      ["credential", credentialId],
      ["runner", runnerId],
    ] as const) {
      if (id && !uses(kind, id))
        return fail(400, "sector.not_granted", `Grant the ${kind} to the sector for use first`);
    }
    const credential = credentialId === undefined ? row.executionProfile.credentialId : credentialId;
    const runner = runnerId === undefined ? row.executionProfile.runnerId : runnerId;
    const concurrency = maxConcurrency === undefined ? row.executionProfile.maxConcurrency : maxConcurrency;
    return {
      ...rest,
      ...(credential && { credentialId: credential }),
      ...(runner && { runnerId: runner }),
      ...(concurrency != null && { maxConcurrency: concurrency }),
    };
  }

  private policy(raw: unknown): T.SectorPolicy | FilesReply {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      return fail(400, "invalid_request", "policy must be an object");
    const allowedKeys = new Set(["browser", "commands", "requireSandbox", "secretAllowlist"]);
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.has(key)) return fail(400, "invalid_request", `Unknown policy field: ${key}`);
    }
    const candidate = raw as Record<string, unknown>;
    const next: T.SectorPolicy = {};
    if (candidate.browser !== undefined) {
      next.browser = candidate.browser as T.SectorBrowserPolicy;
    }
    if (candidate.requireSandbox !== undefined) {
      if (typeof candidate.requireSandbox !== "boolean")
        return fail(400, "invalid_request", "requireSandbox must be a boolean");
      next.requireSandbox = candidate.requireSandbox;
    }
    if (candidate.commands !== undefined) {
      if (
        typeof candidate.commands !== "object" ||
        candidate.commands === null ||
        Array.isArray(candidate.commands)
      )
        return fail(400, "invalid_request", "commands must be an object");
      const cmd = candidate.commands as Record<string, unknown>;
      if (!COMMAND_APPROVAL_MODES.some((each) => each === cmd.mode))
        return fail(400, "invalid_request", "Invalid command approval mode");
      if (!Array.isArray(cmd.rules) || cmd.rules.length > COMMAND_RULES_MAX)
        return fail(400, "invalid_request", `rules must have at most ${COMMAND_RULES_MAX} entries`);
      const rules: T.CommandRule[] = [];
      for (const item of cmd.rules) {
        if (typeof item !== "object" || item === null || Array.isArray(item))
          return fail(400, "invalid_request", "Invalid command rule");
        const rule = item as Record<string, unknown>;
        const prefix = typeof rule.prefix === "string" ? rule.prefix.trim() : "";
        if (
          !COMMAND_RULE_KINDS.some((each) => each === rule.kind) ||
          !COMMAND_RULE_ACTIONS.some((each) => each === rule.action) ||
          prefix.length === 0 ||
          prefix.length > 300 ||
          /[\n\r\0]/.test(prefix)
        )
          return fail(400, "invalid_request", "Invalid command rule");
        rules.push({
          kind: rule.kind as T.CommandRuleKind,
          prefix,
          action: rule.action as T.CommandRuleAction,
        });
      }
      next.commands = { mode: cmd.mode as T.CommandApprovalMode, rules };
    }
    if (candidate.secretAllowlist !== undefined) {
      if (!Array.isArray(candidate.secretAllowlist) || candidate.secretAllowlist.length > 200)
        return fail(400, "invalid_request", "secretAllowlist must have at most 200 entries");
      const secretAllowlist: string[] = [];
      for (const item of candidate.secretAllowlist) {
        const name = typeof item === "string" ? item.trim() : "";
        if (name.length === 0 || name.length > 200)
          return fail(400, "invalid_request", "Invalid secret allowlist entry");
        secretAllowlist.push(name);
      }
      next.secretAllowlist = secretAllowlist;
    }
    return next;
  }

  private shown(scope: Scope, row: T.Sector): T.Sector {
    return can(scope.role, "view_usage") ? row : { ...row, budgetPerMonthUsd: null };
  }

  private operations(): Record<string, Handler> {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply): Handler =>
      (params, session) => {
        const scope = this.scope(session);
        return "status" in scope ? scope : handler(scope, params);
      };
    const onSector = (
      need: keyof Access | null,
      handler: (scope: Scope, row: T.Sector, params: Record<string, unknown>) => FilesReply,
      live = false,
    ) =>
      within((scope, params) => {
        const row = this.sectors.find((each) => each.id === params.sectorId);
        if (row === undefined) return fail(404, "sector.not_found", "Sector not found");
        if (need !== null && !this.access(scope, row.id)[need]) return fail(403, "forbidden", "Forbidden");
        if (live && row.archivedAt !== null) return fail(409, "sector.archived", "The sector is archived");
        return handler(scope, row, params);
      });
    const changed = (scope: Scope, row: T.Sector, fields: Partial<T.Sector>) => {
      Object.assign(row, fields, { updatedAt: new Date(Date.parse(row.updatedAt) + 1000).toISOString() });
      return reply(200, { sector: this.shown(scope, row) });
    };
    const onProcess = (
      handler: (row: T.Process, params: Record<string, unknown>) => FilesReply,
      live = false,
    ) =>
      within((scope, params) => {
        const row = this.processes.find((each) => each.id === params.processId);
        if (row === undefined) return fail(404, "not_found", "Process not found");
        if (!this.access(scope, row.sectorId).manage) return fail(403, "forbidden", "Forbidden");
        const archived = this.sectors.find((each) => each.id === row.sectorId)?.archivedAt != null;
        if (live && archived) return fail(409, "sector.archived", "The sector is archived");
        return handler(row, params);
      });

    return {
      listSectors: within((scope, params) => {
        const archived = params.archived === "1";
        const rows = this.sectors.filter((row) => archived || row.archivedAt === null);
        return reply(200, { sectors: rows.map((row) => this.shown(scope, row)) });
      }),
      listSectorSummaries: within((scope, params) => {
        if (params.window !== undefined && params.window !== "7d" && params.window !== "30d") {
          return fail(400, "invalid_request", "Invalid window");
        }
        const window: T.CoverageWindow = params.window === "30d" ? "30d" : "7d";
        const money = can(scope.role, "view_usage");
        const nowMs = Date.parse(AT);
        const sinceMs = nowMs - (window === "30d" ? 30 : 7) * 86_400_000;
        const rows = this.sectors
          .filter((row) => row.archivedAt === null && this.access(scope, row.id).member)
          .sort((a, b) => a.name.localeCompare(b.name));
        const summaries = rows.map((row) => {
          const sectorRuns = this.runs.filter((item) => item.sectorId === row.id && item.mode === "live");
          const activeRuns = sectorRuns.filter(
            (item) =>
              item.status === "queued" ||
              item.status === "running" ||
              item.status === "waiting" ||
              item.status === "paused",
          ).length;
          const inWindow = (item: T.ProcessRun) => {
            if (item.finishedAt === null) return false;
            const ms = Date.parse(item.finishedAt);
            return ms > sinceMs && ms <= nowMs;
          };
          const succeeded = sectorRuns.filter((item) => item.status === "succeeded" && inWindow(item)).length;
          const failed = sectorRuns.filter((item) => item.status === "failed" && inWindow(item)).length;
          const rawOpen = this.decisions.filter(
            (item) => item.sectorId === row.id && item.status === "pending",
          ).length;
          const cov = this.coverage.get(`${row.id}/${window}`) ?? {
            automatic: 0,
            blocked: 0,
            gaps: 0,
            total: 0,
          };
          const budget = this.budgets.get(row.id);
          return {
            sectorId: row.id,
            name: row.name,
            slug: row.slug,
            status: row.status,
            pausedReason: row.pausedReason,
            activeRuns,
            succeeded,
            failed,
            pendingDecisions: Math.min(rawOpen, 100),
            pendingDecisionsMore: rawOpen > 100,
            coverage: { ...cov, sectorId: row.id, window },
            ...(money && {
              spendUsd: budget?.spentUsd ?? 0,
              capUsd: budget ? budget.limitUsd : row.budgetPerMonthUsd,
            }),
          };
        });
        return reply(200, { summaries });
      }),
      createSector: within((scope, params) => {
        if (!can(scope.role, "configure")) return fail(403, "forbidden", "Forbidden");
        const name = text(params.name)?.trim() ?? "";
        if (name === "") return fail(400, "invalid_request", "A sector needs a name");
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        if (this.sectors.some((row) => row.slug === slug))
          return fail(409, "sector.slug_taken", "Another sector of the workspace has this slug");
        const row = sector({
          id: `sec_${slug}`,
          name,
          slug,
          description: text(params.description) ?? "",
          budgetPerMonthUsd: typeof params.budgetPerMonthUsd === "number" ? params.budgetPerMonthUsd : null,
        });
        this.sectors.push(row);
        return reply(201, { sector: row });
      }),
      getSector: onSector(null, (scope, row) => reply(200, { sector: this.shown(scope, row) })),
      updateSector: onSector(
        "manage",
        (scope, row, params) => {
          const admin = this.access(scope, row.id).admin;
          if ((params.budgetPerMonthUsd !== undefined || params.policy !== undefined) && !admin)
            return fail(403, "forbidden", "Only an admin sets a sector's budget and policy");
          let executionProfile: T.SectorExecutionProfile | undefined;
          if (params.executionProfile !== undefined) {
            const next = this.profile(row, params.executionProfile as T.SectorExecutionProfile, admin);
            if ("status" in next) return next;
            executionProfile = next;
          }
          let policy: T.SectorPolicy | undefined;
          if (params.policy !== undefined) {
            const next = this.policy(params.policy);
            if ("status" in next) return next;
            policy = next;
          }
          return changed(scope, row, {
            ...(executionProfile !== undefined && { executionProfile }),
            ...(policy !== undefined && { policy }),
            ...(text(params.name) !== undefined && { name: text(params.name) }),
            ...(text(params.description) !== undefined && { description: text(params.description) }),
            ...(params.budgetPerMonthUsd !== undefined && {
              budgetPerMonthUsd: params.budgetPerMonthUsd as number | null,
            }),
          });
        },
        true,
      ),
      deleteSector: onSector("admin", (_scope, row) => {
        if (this.history.has(row.id))
          return fail(409, "sector.has_history", "This sector has history: archive it instead");
        this.sectors = this.sectors.filter((each) => each.id !== row.id);
        return reply(204, null);
      }),
      archiveSector: onSector("admin", (scope, row) => changed(scope, row, { archivedAt: AT })),
      pauseSector: onSector(
        "manage",
        (scope, row, params) =>
          changed(scope, row, { status: "paused", pausedAt: AT, pausedReason: text(params.reason) ?? null }),
        true,
      ),
      resumeSector: onSector(
        "manage",
        (scope, row) => changed(scope, row, { status: "active", pausedAt: null, pausedReason: null }),
        true,
      ),
      getSectorBudget: onSector(null, (scope, row) => {
        if (!can(scope.role, "view_usage")) return fail(403, "forbidden", "Forbidden");
        const status = this.budgets.get(row.id) ?? {
          limitUsd: row.budgetPerMonthUsd,
          spentUsd: 0,
          reservedUsd: 0,
          remainingUsd: row.budgetPerMonthUsd,
          paused: row.status === "paused",
          period: "2026-11",
        };
        return reply(200, { budget: { ...status, sectorId: row.id } });
      }),
      listSectorMembers: onSector("member", (_scope, row) =>
        reply(200, { members: this.members.filter((each) => each.sectorId === row.id) }),
      ),
      setSectorMember: onSector(
        "manage",
        (_scope, row, params) => {
          const userId = text(params.userId) ?? "";
          const role = params.role === "lead" ? "lead" : "member";
          const found = this.members.find((each) => each.sectorId === row.id && each.userId === userId);
          const member = found ?? { sectorId: row.id, userId, role, createdAt: AT };
          member.role = role;
          if (found === undefined) this.members.push(member);
          return reply(200, { member });
        },
        true,
      ),
      deleteSectorMember: onSector("manage", (_scope, row, params) => {
        const before = this.members.length;
        this.members = this.members.filter(
          (each) => !(each.sectorId === row.id && each.userId === params.userId),
        );
        if (this.members.length === before) return fail(404, "not_found", "Member not found");
        return reply(204, null);
      }),
      listSectorGrants: onSector("member", (_scope, row) =>
        reply(200, {
          grants: this.grants.filter((each) => each.sectorId === row.id && each.revokedAt === null),
        }),
      ),
      createSectorGrant: onSector(
        "admin",
        (scope, row, params) => {
          const resourceKind = params.resourceKind as T.SectorGrantKind;
          const resourceId = text(params.resourceId) ?? "";
          if (!this.grantable(resourceKind, resourceId)) return fail(404, "not_found", "Resource not found");
          if (
            this.grants.some(
              (each) =>
                each.sectorId === row.id &&
                each.resourceKind === resourceKind &&
                each.resourceId === resourceId &&
                each.revokedAt === null,
            )
          )
            return fail(409, "sector.grant_exists", "The sector already has this resource; revoke it first");
          const grant: T.SectorGrant = {
            id: `grt_${this.grants.length + 1}`,
            sectorId: row.id,
            resourceKind,
            resourceId,
            mode: (params.mode as T.SectorGrantMode | undefined) ?? "use",
            createdAt: AT,
            createdBy: scope.userId,
            revokedAt: null,
          };
          this.grants.push(grant);
          return reply(201, { grant });
        },
        true,
      ),
      revokeSectorGrant: onSector("admin", (_scope, row, params) => {
        const grant = this.grants.find(
          (each) => each.sectorId === row.id && each.id === params.grantId && each.revokedAt === null,
        );
        if (grant === undefined) return fail(404, "not_found", "Grant not found");
        grant.revokedAt = AT;
        return reply(200, { grant });
      }),
      listProcesses: within((scope, params) =>
        reply(200, {
          processes: this.processes.filter(
            (each) =>
              (params.sectorId === undefined || each.sectorId === params.sectorId) &&
              this.access(scope, each.sectorId).member,
          ),
        }),
      ),
      pauseProcess: onProcess((row, params) => {
        Object.assign(row, { status: "paused", pausedReason: text(params.reason) ?? null });
        return reply(200, { process: row });
      }),
      resumeProcess: onProcess((row) => {
        Object.assign(row, { status: "active", pausedReason: null });
        return reply(200, { process: row });
      }, true),
      listProcessRuns: within((scope, params) => {
        const row = this.processes.find((each) => each.id === params.processId);
        if (row === undefined) return fail(404, "not_found", "Process not found");
        if (!this.access(scope, row.sectorId).member) return fail(403, "forbidden", "Forbidden");
        const limit = Math.min(Math.max(Number(params.limit ?? 20) || 20, 1), 100);
        const runs = this.runs.filter((each) => each.processId === row.id).slice(0, limit);
        return reply(200, { runs, nextCursor: null });
      }),
      listDecisions: within((scope, params) => {
        const open = params.status === "open";
        const limit = Math.min(Math.max(Number(params.limit ?? 50) || 50, 1), 100);
        const ownsApproval = (each: T.DecisionItem) => {
          if (each.kind !== "action_approval") return false;
          const approval =
            each.approvalId === null
              ? undefined
              : this.server.control.approvals.find((entry) => entry.approval.id === each.approvalId)
                  ?.approval;
          if (approval !== undefined) return approval.ownerUserId === scope.userId;
          const agentId = typeof each.payload.agentId === "string" ? each.payload.agentId : null;
          return (
            agentId !== null &&
            this.server.agents.some((agent) => agent.id === agentId && agent.ownerUserId === scope.userId)
          );
        };
        const all = this.decisions
          .filter(
            (each) =>
              (each.sectorId === null || this.access(scope, each.sectorId).member || ownsApproval(each)) &&
              (params.sectorId === undefined || each.sectorId === params.sectorId) &&
              (params.status === undefined || (each.status === "pending") === open),
          )
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
        const from = params.cursor === undefined ? 0 : all.findIndex((each) => each.id === params.cursor) + 1;
        const decisions = all.slice(from, from + limit);
        const more = from + limit < all.length;
        return reply(200, { decisions, nextCursor: more ? (decisions.at(-1)?.id ?? null) : null });
      }),
      getDecisionCoverage: within((scope, params) => {
        const sectorId = text(params.sectorId) ?? null;
        const allowed = sectorId !== null && this.access(scope, sectorId).member;
        if (!allowed && !can(scope.role, "view_usage")) return fail(403, "forbidden", "Forbidden");
        const window = params.window === "30d" ? "30d" : "7d";
        const counts = this.coverage.get(`${sectorId}/${window}`) ?? {
          automatic: 0,
          blocked: 0,
          gaps: 0,
          total: 0,
        };
        return reply(200, { ...counts, sectorId, window });
      }),
    };
  }
}
