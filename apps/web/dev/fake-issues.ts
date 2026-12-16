// What the fake server keeps for issues beyond the board: the agent's sessions, sub-issues and blocking,
// the typed fields and saved views, and the AI's drafts, checks and triage (answered by plain rules, never a
// model). Each read and write follows the server's rules: an issue the caller can't see is a missing one, a
// session starts only with an agent the caller may talk to, and a block that would close a loop is refused.
// Never part of the production build.
import type * as T from "@vanr/contract";
import type { FilesReply } from "./fake-files.ts";

export type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Params = Record<string, unknown>;
type Op = (params: Params, session: string | undefined) => FilesReply;

/** What the extras use of the issues' fake: the issue store and its rules. */
export type IssueKit<Issue extends T.Issue & { workspaceId: string }> = {
  now: () => string;
  id: (prefix: string) => string;
  issues: () => Issue[];
  sees: (scope: Scope, issue: Issue) => boolean;
  view: (issue: Issue, scope: Scope) => T.Issue;
  log: (issue: Issue, author: T.ActorRef, event: string, said: string, vars?: Record<string, string>) => void;
  talks: (scope: Scope, agentId: string) => T.Agent | undefined;
  messages: () => T.Message[];
  /** Whether the person reads the channel: one of the workspace, public or with them in it. */
  readsChannel: (userId: string, channelId: string, workspaceId: string) => boolean;
  within: (handler: (scope: Scope, params: Params) => FilesReply) => Op;
  withIssue: (handler: (scope: Scope, issue: Issue, params: Params) => FilesReply) => Op;
  /** Checks whether the caller may mutate the issue (403 for private project viewers). */
  canEdit?: (scope: Scope, issue: Issue) => FilesReply | null;
  /** Role of the caller on a project ("none" when missing or invisible), for project-scoped issue views. */
  projectRole?: (scope: Scope, projectId: string) => "none" | "viewer" | "editor" | "manager";
  /** Emits an audience-scoped `project.updated` event when a shared project view changes. */
  emitProjectUpdated?: (workspaceId: string, projectId: string) => void;
};

type FakeSession = T.IssueSession & { workspaceId: string };
type FakeField = T.IssueField & { workspaceId: string };
type FakeView = T.IssueView & { workspaceId: string };

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const missing = () => fail(404, "not_found", "Issue not found");
const OPEN: T.IssueSessionState[] = ["pending", "active", "awaiting_input"];
const EMPTY_FILTER: T.IssueFilter = { match: "all", rules: [] };
export const isClosed = (stage: T.IssueStage) => stage === "done" || stage === "canceled";

export class FakeIssueExtras {
  sessions: FakeSession[] = [];
  fields: FakeField[] = [];
  views: FakeView[] = [];
  /** Who blocks whom, by issue id. */
  blocks: { blockerId: string; blockedId: string }[] = [];
  /** Each issue's parent, by issue id. */
  parents = new Map<string, string>();

  clear(): void {
    this.sessions = [];
    this.fields = [];
    this.views = [];
    this.blocks = [];
    this.parents = new Map();
  }

  /** The relations and the latest session, as the reader sees them. */
  decorate<I extends T.Issue & { workspaceId: string }>(kit: IssueKit<I>, issue: I, scope: Scope): T.Issue {
    const seen = (id: string) => kit.issues().find((each) => each.id === id && kit.sees(scope, each));
    const ref = (other: I): T.IssueRef => ({
      id: other.id,
      number: other.number,
      status: other.status,
      title: other.title,
    });
    const refs = (ids: string[]) => ids.flatMap((id) => [seen(id)].filter((x) => x !== undefined).map(ref));
    const parentId = this.parents.get(issue.id);
    const parent = parentId === undefined ? undefined : seen(parentId);
    const session = this.sessions.filter((each) => each.issueId === issue.id).at(-1) ?? null;
    return {
      ...issue,
      parent: parent === undefined ? null : ref(parent),
      subIssues: [...this.parents]
        .filter(([, p]) => p === issue.id)
        .map(([child]) => seen(child))
        .filter((x): x is I => x !== undefined)
        .sort((a, b) => {
          const ap = a.subtaskPosition ?? null;
          const bp = b.subtaskPosition ?? null;
          if (ap !== null && bp !== null && ap !== bp) return ap - bp;
          if (ap !== null && bp === null) return -1;
          if (ap === null && bp !== null) return 1;
          return a.number - b.number;
        })
        .map(ref),
      blockedBy: refs(this.blocks.filter((b) => b.blockedId === issue.id).map((b) => b.blockerId)),
      blocks: refs(this.blocks.filter((b) => b.blockerId === issue.id).map((b) => b.blockedId)),
      session: session === null ? null : this.sessionView(session, scope),
      work:
        session === null
          ? issue.work
          : {
              state: OPEN.includes(session.state)
                ? "working"
                : session.state === "error"
                  ? "blocked"
                  : "idle",
              reason: session.reason,
              runId: session.runId,
            },
    };
  }

  private sessionView(session: FakeSession, scope: Scope): T.IssueSession {
    const { workspaceId: _, ...rest } = session;
    // The session's conversation is the requester's DM with the agent: only they see what the agent did there.
    const reads = session.requestedBy === scope.user.id;
    // What it spent shows only to whoever sees the workspace's spend.
    const spends = scope.role === "admin" || scope.role === "owner";
    return {
      ...rest,
      activities: reads ? (rest.activities ?? []) : null,
      costUsd: spends ? rest.costUsd : null,
    };
  }

  /** Ends the issue's open sessions, but the one of `keep`. */
  /** Whether a field takes the value, by its kind (null clears it): a select only one of its options. */
  takes(field: FakeField, value: T.IssueFieldValue | null): boolean {
    if (value === null) return true;
    switch (field.kind) {
      case "checkbox":
        return typeof value === "boolean";
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "select":
        return field.options.some((option) => option.id === value && option.retired !== true);
      default:
        return typeof value === "string";
    }
  }

  /** Whether the agent has a session still open on the issue. */
  hasOpen(issueId: string, agentId: string): boolean {
    return this.sessions.some(
      (session) => session.issueId === issueId && session.agentId === agentId && OPEN.includes(session.state),
    );
  }

  endSessions(issueId: string, keep: string | null, at: string): void {
    for (const session of this.sessions)
      if (session.issueId === issueId && OPEN.includes(session.state) && session.agentId !== keep) {
        session.state = "canceled";
        session.endedAt = at;
        session.updatedAt = at;
      }
  }

  /** Why the agent's session can't start on an issue at that stage, or null when it can. */
  startRefusal<I extends T.Issue & { workspaceId: string }>(
    kit: IssueKit<I>,
    scope: Scope,
    stage: T.IssueStage,
    agentId: string,
  ): FilesReply | null {
    if (kit.talks(scope, agentId) === undefined)
      return fail(403, "forbidden", "You can't talk to this agent");
    if (isClosed(stage)) return fail(409, "issue.closed", "The issue is closed");
    return null;
  }

  /** Starts the agent's session on the issue, as the server does when it is delegated. */
  start<I extends T.Issue & { workspaceId: string }>(
    kit: IssueKit<I>,
    scope: Scope,
    issue: I,
    agentId: string,
    trigger: T.IssueSessionTrigger,
    brief: T.DelegationLimit | null,
  ): FilesReply | null {
    const refused = this.startRefusal(kit, scope, issue.status, agentId);
    if (refused !== null) return refused;
    const at = kit.now();
    if (trigger === "mention") {
      for (const session of this.sessions) {
        if (session.issueId === issue.id && session.agentId === agentId && OPEN.includes(session.state)) {
          session.state = "canceled";
          session.endedAt = at;
          session.updatedAt = at;
        }
      }
    } else {
      this.endSessions(issue.id, null, at);
    }
    this.sessions.push({
      id: kit.id("ises"),
      workspaceId: issue.workspaceId,
      activities: [
        { at, kind: "thought", runId: "run_fake", seq: 1, text: "Reading the issue and its criteria." },
        { at, kind: "action", runId: "run_fake", seq: 2, tool: "list_issues", ok: true },
      ],
      agentId,
      brief,
      capUsd: issue.sessionCapUsd,
      channelId: `dm_${agentId}_${scope.user.id}`,
      costUsd: 0.02,
      createdAt: at,
      endedAt: null,
      issueId: issue.id,
      issueNumber: issue.number,
      issueTitle: issue.title,
      lastActivityAt: at,
      reason: null,
      requestedBy: scope.user.id,
      runId: "run_fake",
      state: "active",
      trigger,
      updatedAt: at,
    });
    return null;
  }

  /** The parent the issue may take: one the caller sees, and never itself or one under it. */
  checkParent<I extends T.Issue & { workspaceId: string }>(
    kit: IssueKit<I>,
    scope: Scope,
    issueId: string | null,
    parentId: string,
  ): FilesReply | null {
    const parent = kit.issues().find((each) => each.id === parentId && kit.sees(scope, each));
    if (parent === undefined) return fail(404, "not_found", "Parent issue not found");
    for (let at: string | undefined = parentId; at !== undefined; at = this.parents.get(at))
      if (at === issueId) return fail(409, "issue.parent_cycle", "That would put the issue under itself");
    return null;
  }

  operations<I extends T.Issue & { workspaceId: string }>(kit: IssueKit<I>): Record<string, Op> {
    const me = (scope: Scope): T.ActorRef => ({ type: "person", id: scope.user.id });
    const show = (scope: Scope, issue: I) => reply(200, kit.view(issue, scope));
    const fieldsOf = (workspaceId: string) =>
      reply(200, {
        fields: this.fields
          .filter((field) => field.workspaceId === workspaceId)
          .map(({ workspaceId: _, ...field }) => field),
      });
    const viewOut = ({ workspaceId: _, ...view }: FakeView): T.IssueView => view;
    const sessionsOut = (scope: Scope, list: FakeSession[]) =>
      reply(200, { sessions: [...list].reverse().map((each) => this.sessionView(each, scope)) });
    const agentOf = (scope: Scope, params: Params) => {
      const agent = kit.talks(scope, String(params.agentId ?? ""));
      return agent === undefined ? fail(403, "forbidden", "You can't talk to this agent") : agent;
    };
    /** As the server does: a blocker kept to a channel or project the issue isn't in is logged without its number. */
    const logBlocker = (issue: I, blocker: I, scope: Scope, event: string, said: string) =>
      (blocker.channelId !== null && blocker.channelId !== issue.channelId) ||
      ((blocker.projectId ?? null) !== null && blocker.projectId !== (issue.projectId ?? null))
        ? kit.log(issue, me(scope), event, `${said} a private issue`)
        : kit.log(issue, me(scope), event, `${said} #${blocker.number}`, { number: String(blocker.number) });
    return {
      setIssueCriteria: kit.withIssue((scope, issue, params) => {
        const list = Array.isArray(params.criteria)
          ? (params.criteria as { id?: string; text: string }[])
          : [];
        const texts = list.map((each) => each.text.trim());
        if (new Set(texts).size !== texts.length)
          return fail(409, "issue.criterion_twice", "A criterion appears twice");
        issue.criteria = list.map((each) => {
          const kept = issue.criteria.find((criterion) => criterion.id === each.id);
          const text = each.text.trim();
          if (kept === undefined) return { id: kit.id("crit"), text, done: false };
          return text === kept.text ? kept : { ...kept, text, check: null };
        });
        kit.log(issue, me(scope), "criteria", "edited the criteria", {
          count: String(issue.criteria.length),
        });
        return show(scope, issue);
      }),
      setCriterionEvidence: kit.withIssue((scope, issue, params) => {
        const criterion = issue.criteria.find((each) => each.id === params.criterionId);
        if (criterion === undefined) return fail(404, "not_found", "Criterion not found");
        const evidence = Array.isArray(params.evidence) ? (params.evidence as T.CriterionEvidence[]) : [];
        if (evidence.length > 5) return fail(400, "invalid_request", "Five pieces of evidence at most");
        if (evidence.some((each) => each.kind === "link" && !/^https?:\/\/\S+$/i.test(each.text)))
          return fail(400, "invalid_request", "A link starts with http");
        criterion.evidence = evidence;
        criterion.check = null;
        kit.log(issue, me(scope), "evidence", "added evidence", { text: criterion.text });
        return show(scope, issue);
      }),
      checkIssueCriteria: kit.withIssue((scope, issue, params) => {
        const agent = agentOf(scope, params);
        if ("status" in agent) return agent;
        const at = kit.now();
        let passed = 0;
        for (const criterion of issue.criteria) {
          const proof = criterion.evidence ?? [];
          const passes = proof.length > 0 && !proof.some((each) => each.text.includes("fail"));
          criterion.check = {
            agentId: agent.id,
            at,
            passes,
            reason:
              proof.length === 0 ? "No evidence yet." : passes ? "The evidence shows it." : "A test fails.",
          };
          if (passes) {
            criterion.done = true;
            passed++;
          }
        }
        kit.log(issue, me(scope), "criteria_checked", "checked the criteria", {
          passed: String(passed),
          total: String(issue.criteria.length),
        });
        return show(scope, issue);
      }),
      triageIssue: kit.withIssue((scope, issue, params) => {
        const agent = agentOf(scope, params);
        if ("status" in agent) return agent;
        const urgent = /urgent|down/i.test(`${issue.title} ${issue.description}`);
        issue.triage = {
          agentId: agent.id,
          at: kit.now(),
          reason: urgent
            ? "The text says something is urgent or down."
            : "Nothing in the text asks for hurry.",
          state: "pending",
          suggestion: { priority: urgent ? "urgent" : "medium", labels: ["triaged"], delegate: agent.id },
        };
        return show(scope, issue);
      }),
      draftIssueSpec: kit.within((scope, params) => {
        const agent = agentOf(scope, params);
        if ("status" in agent) return agent;
        const channelId = String(params.channelId ?? "");
        if (!kit.readsChannel(scope.user.id, channelId, scope.workspaceId))
          return fail(404, "not_found", "Channel not found");
        const threadId = typeof params.threadId === "string" ? params.threadId : null;
        const inChannel = kit.messages().filter((each) => each.channelId === channelId);
        // Without a thread: the channel's messages up to the one picked, as the server reads them.
        const picked = typeof params.messageId === "string" ? params.messageId : null;
        const upTo =
          picked === null ? inChannel.length : inChannel.findIndex((each) => each.id === picked) + 1;
        if (threadId === null && upTo === 0) return fail(404, "not_found", "Message not found");
        const said = (
          threadId === null
            ? inChannel.slice(0, upTo).filter((each) => each.threadId === null || each.threadId === undefined)
            : inChannel.filter((each) => each.id === threadId || each.threadId === threadId)
        )
          .map((each) => each.body)
          .join("\n");
        const lines = said.split("\n").map((line) => line.trim());
        const title = lines.find((line) => line !== "" && !line.startsWith("-")) ?? "";
        if (title === "") return fail(409, "issue.spec_empty", "Nothing to write from");
        return reply(200, {
          spec: {
            title,
            description: `From the conversation: ${title}`,
            criteria: lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2)),
            subIssues: lines
              .filter((line) => line.startsWith("* "))
              .map((line) => ({ title: line.slice(2), criteria: [] })),
          },
        });
      }),
      addIssueBlocker: kit.withIssue((scope, issue, params) => {
        const refused = kit.canEdit?.(scope, issue);
        if (refused) return refused;
        const blocker = kit
          .issues()
          .find((each) => each.id === params["body.issueId"] && kit.sees(scope, each));
        if (blocker === undefined) return missing();
        const reaches = (from: string): boolean =>
          from === blocker.id || this.blocks.some((b) => b.blockerId === from && reaches(b.blockedId));
        if (blocker.id === issue.id || reaches(issue.id))
          return fail(409, "issue.block_cycle", "That block would close a loop");
        // Sent again: the block is already there, and nothing more is logged.
        if (this.blocks.some((b) => b.blockerId === blocker.id && b.blockedId === issue.id))
          return show(scope, issue);
        this.blocks.push({ blockerId: blocker.id, blockedId: issue.id });
        logBlocker(issue, blocker, scope, "blocked_by", "marked as blocked by");
        return show(scope, issue);
      }),
      removeIssueBlocker: kit.withIssue((scope, issue, params) => {
        const refused = kit.canEdit?.(scope, issue);
        if (refused) return refused;
        const blocker = kit.issues().find((each) => each.id === params.blockerId && kit.sees(scope, each));
        if (blocker === undefined) return missing();
        const before = this.blocks.length;
        this.blocks = this.blocks.filter((b) => !(b.blockerId === blocker.id && b.blockedId === issue.id));
        if (this.blocks.length < before)
          logBlocker(issue, blocker, scope, "unblocked_by", "no longer blocked by");
        return show(scope, issue);
      }),
      listIssueSessions: kit.withIssue((scope, issue) =>
        sessionsOut(
          scope,
          this.sessions.filter((each) => each.issueId === issue.id),
        ),
      ),
      listMyIssueSessions: kit.within((scope) =>
        sessionsOut(
          scope,
          this.sessions.filter((session) => {
            const issue = kit.issues().find((each) => each.id === session.issueId);
            return (
              issue !== undefined &&
              kit.sees(scope, issue) &&
              (session.requestedBy === scope.user.id ||
                (issue.assignee?.type === "person" && issue.assignee.id === scope.user.id))
            );
          }),
        ),
      ),
      listIssueFields: kit.within((scope) => fieldsOf(scope.workspaceId)),
      createIssueField: kit.within((scope, params) => {
        const name = String(params.name ?? "").trim();
        const kind = params.kind as T.IssueFieldKind;
        const options = Array.isArray(params.options) ? (params.options as { label: string }[]) : [];
        if (name === "") return fail(400, "invalid_request", "A field needs a name");
        if (kind === "select" && options.length === 0)
          return fail(400, "issue.field_options", "A select needs an option");
        this.fields.push({
          id: kit.id("ifld"),
          workspaceId: scope.workspaceId,
          kind,
          name,
          options: options.map((each) => ({ id: kit.id("opt"), label: each.label })),
        });
        return fieldsOf(scope.workspaceId);
      }),
      updateIssueField: kit.within((scope, params) => {
        const field = this.fields.find(
          (each) => each.id === params.fieldId && each.workspaceId === scope.workspaceId,
        );
        if (field === undefined) return fail(404, "not_found", "Field not found");
        // Checked before anything changes, as the server does.
        const asked = Array.isArray(params.options)
          ? (params.options as { id?: string; label: string }[])
          : null;
        if (asked !== null) {
          if (field.kind !== "select")
            return fail(400, "issue.field_options", "Only a select field has options");
          if (asked.length === 0)
            return fail(400, "issue.field_options", "A select field needs at least one option");
          if (asked.length > 50) return fail(400, "issue.field_options", "At most 50 options");
          const known = new Set(field.options.map((option) => option.id));
          if (asked.some((each) => each.id !== undefined && !known.has(each.id)))
            return fail(400, "issue.field_options", "Unknown option");
        }
        // As the server does: a label typed again brings its retired option back, a removed option retires (its
        // issues keep the value), and at most 200 options are retired.
        const sent = new Set((asked ?? []).flatMap((each) => (each.id ? [each.id] : [])));
        const back = new Map(
          field.options.filter((o) => o.retired === true && !sent.has(o.id)).map((o) => [o.label, o.id]),
        );
        const listed = (asked ?? []).map((each) => {
          const id = each.id ?? back.get(each.label) ?? kit.id("opt");
          if (each.id === undefined) back.delete(each.label);
          return { id, label: each.label };
        });
        const ids = new Set(listed.map((option) => option.id));
        const retired = field.options
          .filter((option) => !ids.has(option.id))
          .map((option) => ({ id: option.id, label: option.label, retired: true }));
        if (asked !== null && retired.length > 200)
          return fail(
            400,
            "issue.field_options",
            "At most 200 removed options: type a removed option's label again to bring it back",
          );
        if (typeof params.name === "string") field.name = params.name.trim();
        if (asked !== null) field.options = [...listed, ...retired];
        return fieldsOf(scope.workspaceId);
      }),
      deleteIssueField: kit.within((scope, params) => {
        if (scope.role !== "admin" && scope.role !== "owner")
          return fail(403, "forbidden", "Only an admin removes a field");
        // Only a field of this workspace, and only its issues' values in it.
        const field = this.fields.find(
          (each) => each.id === params.fieldId && each.workspaceId === scope.workspaceId,
        );
        if (field === undefined) return fail(404, "not_found", "Field not found");
        this.fields = this.fields.filter((each) => each !== field);
        for (const issue of kit.issues())
          if (issue.workspaceId === scope.workspaceId) delete issue.fields[field.id];
        return fieldsOf(scope.workspaceId);
      }),
      listIssueViews: kit.within((scope, params) => {
        const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
        if (projectId !== undefined && projectId !== "none") {
          const role = kit.projectRole?.(scope, projectId) ?? "none";
          if (role === "none") return fail(404, "not_found", "Project not found");
        }
        return reply(200, {
          views: this.views
            .filter(
              (view) =>
                view.workspaceId === scope.workspaceId && (view.shared || view.createdBy === scope.user.id),
            )
            .filter((view) => {
              const vp = view.projectId ?? null;
              if (projectId === "none") return vp === null;
              if (projectId !== undefined) return vp === projectId;
              if (vp === null) return true;
              return (kit.projectRole?.(scope, vp) ?? "none") !== "none";
            })
            .slice(0, 200)
            .map(viewOut),
        });
      }),
      createIssueView: kit.within((scope, params) => {
        const name = String(params.name ?? "").trim();
        if (name === "" || name.length > 60) return fail(400, "invalid_request", "A view needs a name");
        const projectId =
          "projectId" in params && typeof params.projectId === "string" ? params.projectId : null;
        if (projectId !== null) {
          const role = kit.projectRole?.(scope, projectId) ?? "none";
          if (role === "none") return fail(404, "not_found", "Project not found");
          if (role === "viewer") {
            return fail(403, "forbidden", "You don't have permission for this project action");
          }
        }
        const at = kit.now();
        const view: FakeView = {
          id: kit.id("iview"),
          workspaceId: scope.workspaceId,
          projectId,
          createdAt: at,
          createdBy: scope.user.id,
          filter: (params.filter as T.IssueFilter | undefined) ?? EMPTY_FILTER,
          viewType:
            "viewType" in params
              ? ((params.viewType as T.ProjectViewType | null | undefined) ?? null)
              : "list",
          groupBy: "groupBy" in params && typeof params.groupBy === "string" ? params.groupBy : null,
          sortBy: Array.isArray(params.sortBy) ? (params.sortBy as T.IssueViewSort[]) : null,
          columns: Array.isArray(params.columns) ? (params.columns as string[]) : null,
          name,
          shared: params.shared === true,
          updatedAt: at,
        };
        this.views.unshift(view);
        if (projectId !== null && view.shared) {
          kit.emitProjectUpdated?.(scope.workspaceId, projectId);
        }
        return reply(201, viewOut(view));
      }),
      updateIssueView: kit.within((scope, params) => {
        const view = this.views.find(
          (each) =>
            each.id === params.viewId &&
            each.workspaceId === scope.workspaceId &&
            (each.shared || each.createdBy === scope.user.id),
        );
        if (view === undefined) return fail(404, "not_found", "View not found");
        const currentProjId = view.projectId ?? null;
        if (currentProjId !== null) {
          const role = kit.projectRole?.(scope, currentProjId) ?? "none";
          if (role === "none") return fail(404, "not_found", "View not found");
          if (view.createdBy === scope.user.id) {
            if (role === "viewer") {
              return fail(403, "forbidden", "You don't have permission for this project action");
            }
          } else if (role !== "manager") {
            return fail(403, "forbidden", "Only its author or a project manager changes a view");
          }
        } else if (view.createdBy !== scope.user.id) {
          return fail(403, "forbidden", "Only its author changes a view");
        }
        const nextProjId =
          "projectId" in params
            ? typeof params.projectId === "string"
              ? params.projectId
              : null
            : currentProjId;
        if (nextProjId !== currentProjId && nextProjId !== null) {
          const role = kit.projectRole?.(scope, nextProjId) ?? "none";
          if (role === "none") return fail(404, "not_found", "Project not found");
          if (role === "viewer") {
            return fail(403, "forbidden", "You don't have permission for this project action");
          }
        }
        const wasShared = view.shared;
        if (typeof params.name === "string") view.name = params.name.trim();
        if (params.filter !== undefined) view.filter = params.filter as T.IssueFilter;
        if ("projectId" in params) view.projectId = nextProjId;
        if ("viewType" in params)
          view.viewType = (params.viewType as T.ProjectViewType | null | undefined) ?? null;
        if ("groupBy" in params) view.groupBy = typeof params.groupBy === "string" ? params.groupBy : null;
        if ("sortBy" in params)
          view.sortBy = Array.isArray(params.sortBy) ? (params.sortBy as T.IssueViewSort[]) : null;
        if ("columns" in params)
          view.columns = Array.isArray(params.columns) ? (params.columns as string[]) : null;
        if (typeof params.shared === "boolean") view.shared = params.shared;
        view.updatedAt = kit.now();
        if (wasShared || view.shared) {
          if (currentProjId !== null) kit.emitProjectUpdated?.(scope.workspaceId, currentProjId);
          if (nextProjId !== null && nextProjId !== currentProjId) {
            kit.emitProjectUpdated?.(scope.workspaceId, nextProjId);
          }
        }
        return reply(200, viewOut(view));
      }),
      deleteIssueView: kit.within((scope, params) => {
        const view = this.views.find(
          (each) =>
            each.id === params.viewId &&
            each.workspaceId === scope.workspaceId &&
            (each.shared || each.createdBy === scope.user.id),
        );
        if (view === undefined) return fail(404, "not_found", "View not found");
        const currentProjId = view.projectId ?? null;
        const admin = scope.role === "admin" || scope.role === "owner";
        if (currentProjId !== null) {
          const role = kit.projectRole?.(scope, currentProjId) ?? "none";
          if (role === "none") return fail(404, "not_found", "View not found");
          if (view.createdBy === scope.user.id) {
            if (role === "viewer") {
              return fail(403, "forbidden", "You don't have permission for this project action");
            }
          } else if (!(view.shared && role === "manager")) {
            return fail(403, "forbidden", "Only its author or a project manager removes a view");
          }
        } else if (view.createdBy !== scope.user.id && !(view.shared && admin)) {
          return fail(403, "forbidden", "Only its author or an admin removes a view");
        }
        this.views = this.views.filter((each) => each.id !== view.id);
        if (currentProjId !== null && view.shared) {
          kit.emitProjectUpdated?.(scope.workspaceId, currentProjId);
        }
        return reply(204, null);
      }),
    };
  }
}
