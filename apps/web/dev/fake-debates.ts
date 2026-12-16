// Debates for the fake server: the list, one debate, opening one, the estimate of what it can cost and
// the numbers of the last days. The answers follow the server's rules: a debate of a channel the caller
// doesn't read is one that doesn't exist (unless they take part), an agent or a sector at an open table
// shows only by its pseudonym, the table has 1 to 8 sectors (or, made before, live agents) and 20 seats at
// most, a sector is seated once and only by someone who reads it (when the test installs sectors), an agent
// on someone's personal
// plan sits only at its owner's table, a debate opened from an issue of a private channel stays in that
// channel, and spend goes only to who may see usage. Never part of the production build.
import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Host = FilesHost & {
  agents: (workspaceId: string) => T.Agent[];
  /** Whether the person reads the channel, which must be one of this workspace. */
  readsChannel: (userId: string, channelId: string, workspaceId: string) => boolean;
  isMember: (workspaceId: string, userId: string) => boolean;
  /** Makes an issue as the person, in the channel/project given; its id and number, or the error answer. */
  createIssue: (
    workspaceId: string,
    userId: string,
    issue: {
      title: string;
      description: string;
      channelId: string | null;
      projectId?: string | null;
      parentId?: string | null;
    },
  ) => { id: string; number: number; title: string } | FilesReply;
  /** An issue the person sees, with its channel, project scope, and audience. */
  issue: (
    workspaceId: string,
    userId: string,
    issueId: string,
  ) =>
    | {
        id: string;
        number: number;
        channelId: string | null;
        publicChannel: boolean;
        projectId: string | null;
        projectRestricted: boolean;
        projectAudience: "workspace" | string[];
      }
    | undefined;
  /** Whether an issue exists in the workspace regardless of caller visibility, for S21 scope checks. */
  issueExists?: (workspaceId: string, issueId: string) => boolean;
  /** Channel visibility and member ids, for validating restricted-project debate channels. */
  channelInfo?: (
    workspaceId: string,
    channelId: string,
  ) => { isPublic: boolean; memberIds: string[] } | undefined;
};
/** As kept: the real author of every post, and each agent's letter, which show only once revealed. */
export type StoredDebate = T.DebateDetail & {
  workspaceId: string;
  spent: number;
  letters: Record<string, string>;
  /** Positions given in the open round: sealed (counted, never sent) until the round closes. */
  sealed: T.DebatePost[];
  sourceIssueId?: string | null;
};
const LETTERS = "ABCDEFGH";
/** While the debate hasn't closed, an agent shows only by its letter (the server's `isAnonymous`). */
const isBlind = (row: Pick<T.Debate, "status">) => row.status === "open" || row.status === "stalled";

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const missing = () => fail(404, "not_found", "Debate not found");
const invalid = (message: string) => fail(400, "invalid_request", message);
const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((each) => typeof each === "string") ? value : null;
const DAY_MS = 86_400_000;

export class FakeDebates {
  debates: StoredDebate[] = [];
  /** Who paired each personal-plan agent's runner, by agent id: only they can seat it. */
  planOwners = new Map<string, string>();
  /**
   * Each person's blind read, by `${debateId}/${userId}`: whether the synthesis came first (drawn once,
   * as the server does) and what they picked, as "debate", "single" or "tie" (null until they pick).
   */
  picks = new Map<string, { debateFirst: boolean; pick: "debate" | "single" | "tie" | null }>();

  constructor(private readonly host: Host) {}

  clear(): void {
    this.debates = [];
    this.planOwners = new Map();
    this.picks = new Map();
  }

  /** The majority of a round's positions (agents' turns and people's answers), as the server counts it. */
  roundMajority(row: StoredDebate, ids: readonly string[]): T.DebateMajority | null {
    // Grouped by the answer's key, as the server does: "Yes" and "yes" are one answer, labelled as first seen.
    const groups = new Map<string, { answer: string; count: number }>();
    for (const post of row.posts)
      if (
        ids.includes(post.id) &&
        post.claimData !== null &&
        (post.kind === "turn" || post.kind === "speaker") &&
        post.meta.role !== "devil"
      ) {
        const hit = groups.get(post.claimData.key) ?? { answer: post.claimData.answer, count: 0 };
        groups.set(post.claimData.key, { answer: hit.answer, count: hit.count + 1 });
      }
    return groups.size === 0
      ? null
      : this.majority([...groups.values()].map((group): [string, number] => [group.answer, group.count]));
  }

  /** Closes the debate with a synthesis from the last round's majority, revealing who spoke. */
  synthesize(workspaceId: string, row: StoredDebate): void {
    if (row.status !== "open" || row.phase !== "concluding") return;
    // The round closes: what was sealed in it is published, as the server's `revealHidden` does.
    if (row.sealed.length > 0) {
      row.posts.push(...row.sealed);
      const ids = row.sealed.map((post) => post.id);
      const current = row.track.roundLimit.find((view) => view.round === row.round);
      const view = current ?? { round: row.round, posts: [], majority: null };
      if (current === undefined) row.track.roundLimit.push(view);
      view.posts.push(...ids);
      // The round's majority now counts what was just published.
      view.majority = this.roundMajority(row, view.posts);
      row.sealed = [];
      row.sealedCount = 0;
    }
    const rounds = row.track.roundLimit;
    const final = rounds.at(-1)?.majority ?? null;
    const winner = final?.winner ?? null;
    Object.assign(row, {
      status: "done",
      phase: null,
      engagedAgentIds: [],
      synthesis: {
        format: row.format,
        revision: (row.synthesis?.revision ?? 0) + 1,
        endReason: row.endReason,
        baseline: rounds[0]?.majority ?? null,
        final,
        structured: {
          summary: winner === null ? "The table did not settle." : `The table settled on ${winner}.`,
          ...(winner !== null && { decision: winner }),
        },
      },
      updatedAt: this.host.now().toISOString(),
    });
    this.host.emit(workspaceId, { type: "debate.concluded", debateId: row.id, title: row.title });
  }

  /** The blind pair in the order drawn for this person, and their pick as "a", "b" or "tie". */
  pair(
    row: StoredDebate,
    read: { debateFirst: boolean; pick: "debate" | "single" | "tie" | null },
  ): T.DebateBlindReview {
    const s = row.synthesis?.structured;
    const opening = row.posts.find((post) => post.round === 0 && post.kind === "turn");
    const debate = [s?.decision, s?.summary].filter(Boolean).join("\n\n");
    const single = [opening?.claimData?.answer, opening?.body].filter(Boolean).join("\n\n");
    const pick =
      read.pick === null
        ? null
        : read.pick === "tie"
          ? "tie"
          : (read.pick === "debate") === read.debateFirst
            ? "a"
            : "b";
    return read.debateFirst ? { a: debate, b: single, pick } : { a: single, b: debate, pick };
  }

  seed(): void {
    this.clear();
    const now = this.host.now().getTime();
    const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
    const ana = { type: "person" as const, id: "usr_ana" };
    // Kept as a value, so it fits both the stall shape with a pseudonym and the one without.
    const stalled = { agentId: "agt_ledger", pseudonym: null, reason: "The model did not answer", round: 1 };
    this.debates = [
      this.make("workspace_birchwood", {
        id: "deb_paper",
        title: "Which paper supplier do we keep?",
        goal: "One supplier for the next quarter, with a reason the print room accepts.",
        createdBy: { type: "person", id: "usr_jonas" },
        requesterUserId: "usr_jonas",
        agentIds: ["agt_scout", "agt_ledger"],
        userIds: ["usr_ana"],
        speakers: [
          { type: "agent", id: "agt_scout" },
          { type: "agent", id: "agt_ledger" },
          { type: "person", id: "usr_ana" },
        ],
        phase: "human_turn",
        round: 1,
        roundLimit: 2,
        waitingUserIds: ["usr_ana"],
        awaitedUserId: "usr_ana",
        options: ["Northpaper", "Mill & Co"],
        updatedAt: ago(1),
      }),
      this.make("workspace_birchwood", {
        id: "deb_ink",
        title: "Should we switch to refillable ink?",
        goal: "A yes or no, with what it saves in a year.",
        createdBy: ana,
        requesterUserId: "usr_ana",
        agentIds: ["agt_scout", "agt_tally"],
        phase: "debating",
        round: 0,
        roundLimit: 1,
        engagedAgentIds: ["agt_tally"],
        updatedAt: ago(2),
      }),
      this.make("workspace_birchwood", {
        id: "deb_hours",
        title: "Do we open on Saturdays?",
        goal: "Decide whether weekend hours pay for themselves.",
        createdBy: { type: "person", id: "usr_iris" },
        requesterUserId: "usr_iris",
        agentIds: ["agt_ledger"],
        status: "stalled",
        phase: null,
        round: 1,
        roundLimit: 3,
        stallInfo: stalled,
        updatedAt: ago(5),
      }),
      this.make("workspace_birchwood", {
        id: "deb_logo",
        format: "plan",
        title: "Which logo goes on the new sign?",
        goal: "Pick the logo for the shop front.",
        createdBy: ana,
        requesterUserId: "usr_ana",
        agentIds: ["agt_scout", "agt_ledger"],
        status: "done",
        phase: null,
        round: 1,
        roundLimit: 1,
        endReason: "unanimous",
        anonymous: false,
        pseudonyms: { agt_scout: "A", agt_ledger: "B" },
        verdictState: { state: "accepted", acceptedAt: ago(20), endorsedBy: "usr_ana" },
        updatedAt: ago(24),
      }),
    ];
    const paper = this.debates[0];
    if (paper !== undefined) {
      // The opening round closed: the agents speak under their letters, as an open debate shows them.
      paper.posts = [
        this.post(
          "pst_p1",
          0,
          { type: "agent", id: "agt_scout" },
          "A",
          "Northpaper delivers in two days.",
          this.claim("Northpaper", 0.8),
        ),
        this.post(
          "pst_p2",
          0,
          { type: "agent", id: "agt_ledger" },
          "B",
          "Mill & Co is cheaper by a tenth.",
          this.claim("Mill & Co", 0.6),
        ),
        this.post(
          "pst_p3",
          0,
          { type: "person", id: "usr_ana" },
          null,
          "I like the faster one.",
          this.claim("Northpaper", null),
        ),
      ];
      paper.track = {
        roundLimit: [
          {
            round: 0,
            posts: ["pst_p1", "pst_p2", "pst_p3"],
            // The server's round majority counts the people's positions too.
            majority: this.majority([
              ["Northpaper", 2],
              ["Mill & Co", 1],
            ]),
          },
        ],
        synthesis: null,
      };
      // Scout already answered round 1: sealed (counted, not shown) until the round closes.
      paper.sealed = [
        this.post(
          "pst_p4",
          1,
          { type: "agent", id: "agt_scout" },
          "A",
          "Still Northpaper.",
          this.claim("Northpaper", 0.8),
        ),
      ];
      paper.sealedCount = paper.sealed.length;
    }
    const logo = this.debates[3];
    if (logo !== undefined) {
      logo.spent = 0.0123;
      const scout = { type: "agent" as const, id: "agt_scout" };
      const ledger = { type: "agent" as const, id: "agt_ledger" };
      logo.posts = [
        this.post(
          "pst_l1",
          0,
          scout,
          "A",
          "The round mark reads at any size.",
          this.claim("Round mark", 0.7),
        ),
        this.post(
          "pst_l2",
          0,
          ledger,
          "B",
          "The wordmark is clearer from the street.",
          this.claim("Wordmark", 0.5),
        ),
        this.post("pst_l3", 1, scout, "A", "Still the round mark.", this.claim("Round mark", 0.8)),
        this.post("pst_l4", 1, ledger, "B", "The street test convinced me.", {
          ...this.claim("Round mark", 0.7),
          changed: true,
          reason: "It reads from across the road",
        }),
        this.post("pst_l5", 1, scout, "A", "Both agree on the round mark.", null, "synthesis"),
      ];
      const split = this.majority([
        ["Round mark", 1],
        ["Wordmark", 1],
      ]);
      const both = this.majority([["Round mark", 2]]);
      logo.track = {
        roundLimit: [
          { round: 0, posts: ["pst_l1", "pst_l2"], majority: split },
          { round: 1, posts: ["pst_l3", "pst_l4"], majority: both },
        ],
        synthesis: "pst_l5",
      };
      logo.synthesis = {
        format: "plan",
        revision: 1,
        endReason: "unanimous",
        baseline: split,
        final: both,
        structured: {
          decision: "Use the round mark on the sign.",
          summary: "Both agents ended on the round mark after the street test.",
          agreements: ["It reads at any size"],
          disagreements: [
            { point: "Colour", sides: [{ position: "Keep it black", mustProve: "that it shows at night" }] },
          ],
          items: [{ title: "Order the sign", owner: "Scout" }, { title: "Tell the landlord" }],
        },
      };
    }
  }

  /** A debate as the server would keep it, with the defaults of a fresh one. */
  make(
    workspaceId: string,
    fields: Partial<T.DebateDetail> &
      Pick<T.DebateDetail, "id" | "title"> & { sourceIssueId?: string | null },
  ): StoredDebate {
    const at = this.host.now().toISOString();
    const agentIds = fields.agentIds ?? [];
    const sectorIds = fields.sectorIds ?? [];
    const debate: StoredDebate = {
      workspaceId,
      spent: 0,
      letters: Object.fromEntries(
        [...agentIds, ...sectorIds].map((id, index) => [id, LETTERS[index] ?? "?"]),
      ),
      sealed: [],
      goal: fields.title,
      agentIds,
      anonymous: true,
      awaitedUserId: null,
      channelId: null,
      createdAt: at,
      createdBy: { type: "person", id: "usr_ana" },
      deadline: null,
      endReason: null,
      engagedAgentIds: [],
      format: "decision",
      leadAgentId: agentIds[0] ?? null,
      leadUserId: null,
      options: [],
      origin: { kind: "manual" },
      phase: "debating",
      pseudonyms: null,
      requesterUserId: null,
      round: 0,
      roundLimit: 1,
      speakers: [
        ...agentIds.map((id) => ({ type: "agent" as const, id })),
        ...sectorIds.map((id) => ({ type: "sector" as const, id })),
      ],
      spendCapPercent: null,
      spendCapUsd: null,
      stallInfo: null,
      status: "open",
      updatedAt: at,
      userIds: [],
      verdictState: null,
      veto: null,
      style: "standard",
      roles: [],
      peopleVotes: [],
      destinations: [],
      waitingUserIds: [],
      issues: [],
      peopleMajority: null,
      calibration: null,
      posts: [],
      sealedCount: 0,
      spentUsd: 0,
      synthesis: null,
      track: { roundLimit: [], synthesis: null },
      ...fields,
    };
    return debate;
  }

  post(
    id: string,
    round: number,
    author: T.ActorRef | null,
    pseudonym: string | null,
    body: string,
    claimData: T.DebateClaim | null,
    kind: T.DebatePost["kind"] = author?.type === "person" ? "speaker" : "turn",
  ): T.DebatePost {
    return {
      id,
      author,
      body,
      claimData,
      createdAt: this.host.now().toISOString(),
      kind,
      meta: {},
      pseudonym,
      replyTo: null,
      round,
      runId: null,
      wantsExtraRound: false,
    };
  }

  claim(answer: string, confidence: number | null): T.DebateClaim {
    return { answer, key: answer.toLowerCase(), confidence, changed: false, evidence: [], reason: "" };
  }

  majority(groups: [string, number][]): T.DebateMajority {
    const total = groups.reduce((sum, [, count]) => sum + count, 0);
    const sorted = [...groups].sort((a, b) => b[1] - a[1]);
    const top = sorted[0];
    const winner = top !== undefined && (sorted[1] === undefined || sorted[1][1] < top[1]) ? top[0] : null;
    return {
      total,
      tie: winner === null,
      unanimous: sorted.length === 1,
      winner,
      winnerKey: winner?.toLowerCase() ?? null,
      groups: sorted.map(([answer, count]) => ({
        answer,
        count,
        key: answer.toLowerCase(),
        meanConfidence: null,
        members: [],
      })),
    };
  }

  /** Who steers: who opened, asked for or leads the debate, or who sets the workspace up. */
  /**
   * Who reads a sector (an admin, or one of its members), when a test installs the workspace's sectors; without
   * it, every sector is read.
   */
  sectorReader: ((userId: string, role: T.Role, sectorId: string) => boolean) | null = null;

  /** Whether the person may seat the sector. */
  readsSector(scope: Scope, sectorId: string): boolean {
    return this.sectorReader?.(scope.user.id, scope.role, sectorId) ?? true;
  }

  steers(scope: Scope, row: StoredDebate): boolean {
    const me = scope.user.id;
    return (
      (row.createdBy.type === "person" && row.createdBy.id === me) ||
      row.requesterUserId === me ||
      row.leadUserId === me ||
      can(scope.role, "configure")
    );
  }

  /** The server's rule: a debate without a channel, or of a channel the person reads, or one they take part in. */
  sees(scope: Scope, row: StoredDebate): boolean {
    if (row.workspaceId !== scope.workspaceId) return false;
    const me = scope.user.id;
    const part =
      row.requesterUserId === me ||
      row.leadUserId === me ||
      (row.createdBy.type === "person" && row.createdBy.id === me) ||
      row.userIds.includes(me);
    return row.channelId === null || part || this.host.readsChannel(me, row.channelId, row.workspaceId);
  }

  /** The list's shape: what `toDebate` sends, without the detail's fields. */
  summary(row: StoredDebate, scope?: Scope): T.Debate {
    const {
      workspaceId: _workspace,
      spent: _spent,
      letters,
      sealed: _sealedPosts,
      sourceIssueId,
      issues: _issues,
      posts: _posts,
      sealedCount: _sealed,
      spentUsd: _spentUsd,
      synthesis: _synthesis,
      track: _track,
      peopleMajority: _peopleMajority,
      calibration: _calibration,
      ...debate
    } = row;
    const blind = isBlind(row);
    // The stall goes out with its pseudonym field (null when unknown), which newer contracts require.
    const stall = row.stallInfo as
      | (NonNullable<T.Debate["stallInfo"]> & { pseudonym?: string | null })
      | null;
    const stallInfo = (
      stall === null ? null : { ...stall, pseudonym: stall.pseudonym ?? null }
    ) as T.Debate["stallInfo"];
    // S21: strip `origin.issueSeq` when the referenced source issue is invisible (or missing) for `scope`.
    let origin = debate.origin;
    if (
      scope !== undefined &&
      origin?.kind === "issue" &&
      sourceIssueId !== undefined &&
      sourceIssueId !== null &&
      this.host.issue(scope.workspaceId, scope.user.id, sourceIssueId) === undefined
    ) {
      const { issueSeq: _hiddenSeq, ...restOrigin } = origin;
      origin = restOrigin;
    }
    return { ...debate, origin, stallInfo, anonymous: blind, pseudonyms: blind ? null : letters };
  }

  /**
   * The detail as the person reads it: while blind an agent's or a sector's post loses its author and run (its letter
   * stays), and spend goes only to who may see usage, null for everyone else.
   */
  detail(scope: Scope, row: StoredDebate): T.DebateDetail {
    const blind = isBlind(row);
    const posts = row.posts.map((post) =>
      blind && (post.author?.type === "agent" || post.author?.type === "sector") && post.kind !== "synthesis"
        ? { ...post, author: null, runId: null }
        : post,
    );
    return {
      ...this.summary(row, scope),
      posts,
      issues: row.issues,
      sealedCount: row.sealedCount,
      synthesis: row.synthesis,
      track: row.track,
      spentUsd: can(scope.role, "view_usage") ? row.spent : null,
      peopleMajority:
        row.peopleVotes.length === 0
          ? null
          : this.majority(
              [...new Set(row.peopleVotes.map((v) => v.key))].map((key): [string, number] => {
                const same = row.peopleVotes.filter((v) => v.key === key);
                return [same[0]?.answer ?? key, same.length];
              }),
            ),
      calibration: blind ? null : row.calibration,
    };
  }

  operations(): Record<string, (params: Record<string, unknown>, session: string | undefined) => FilesReply> {
    const within =
      (handler: (scope: Scope, params: Record<string, unknown>) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params);
      };
    const visible = (scope: Scope) => this.debates.filter((row) => this.sees(scope, row));

    const withOne = (
      handler: (scope: Scope, row: StoredDebate, params: Record<string, unknown>) => FilesReply,
      host?: "host",
    ) =>
      within((scope, params) => {
        const row = visible(scope).find((each) => each.id === params.debateId);
        if (row === undefined) return missing();
        if (host === "host" && !this.steers(scope, row))
          return fail(403, "forbidden", "Only who opened the debate or an admin can do that");
        return handler(scope, row, params);
      });
    const closed = (row: StoredDebate) => row.status === "done" || row.status === "canceled";
    const changed = (scope: Scope, row: StoredDebate, status = 200) => {
      row.updatedAt = this.host.now().toISOString();
      this.host.emit(scope.workspaceId, { type: "debate.updated", debateId: row.id });
      return reply(status, this.detail(scope, row));
    };

    return {
      createDebatePost: withOne((scope, row, params) => {
        if (closed(row)) return fail(409, "debate.closed", "This debate is closed");
        const body = typeof params.body === "string" ? params.body.trim() : "";
        if (body === "" || body.length > 20_000) return invalid("A post has 1 to 20000 characters");
        const me = { type: "person" as const, id: scope.user.id };
        const turn =
          row.status === "open" && row.phase !== "concluding" && row.waitingUserIds.includes(scope.user.id);
        const answer = typeof params.answer === "string" ? params.answer : null;
        const confidence = typeof params.confidence === "number" ? params.confidence : null;
        const post = this.post(
          this.host.id("pst"),
          row.round,
          me,
          null,
          body,
          turn && answer !== null ? this.claim(answer, confidence) : null,
          turn ? "speaker" : "comment",
        );
        const devil = row.roles.some(
          (r) => r.role === "devil" && r.speaker?.type === "person" && r.speaker.id === scope.user.id,
        );
        if (turn && devil) post.meta = { role: "devil" };
        if (turn) {
          // The position stays sealed until the round closes.
          row.sealed.push(post);
          row.sealedCount += 1;
          row.waitingUserIds = row.waitingUserIds.filter((id) => id !== scope.user.id);
          row.awaitedUserId = row.waitingUserIds[0] ?? null;
          if (row.waitingUserIds.length === 0 && row.phase === "human_turn") row.phase = "debating";
        } else {
          row.posts.push(post);
          // Whoever comments takes part from then on, and keeps reading the debate (the server's `commentOn`).
          if (!row.userIds.includes(scope.user.id)) row.userIds = [...row.userIds, scope.user.id];
        }
        this.host.emit(scope.workspaceId, { type: "debate.post_created", debateId: row.id, postId: post.id });
        row.updatedAt = this.host.now().toISOString();
        return reply(201, post);
      }),
      skipDebate: withOne((scope, row) => {
        if (
          !(row.status === "open" && row.phase !== "concluding" && row.waitingUserIds.includes(scope.user.id))
        )
          return fail(409, "debate.out_of_turn", "It isn't your round to answer");
        row.waitingUserIds = row.waitingUserIds.filter((id) => id !== scope.user.id);
        row.awaitedUserId = row.waitingUserIds[0] ?? null;
        if (row.waitingUserIds.length === 0 && row.phase === "human_turn") row.phase = "debating";
        return changed(scope, row);
      }),
      concludeDebate: withOne((scope, row) => {
        if (closed(row)) return fail(409, "debate.closed", "This debate is closed");
        Object.assign(row, {
          status: "open",
          phase: "concluding",
          stallInfo: null,
          waitingUserIds: [],
          awaitedUserId: null,
          engagedAgentIds: row.agentIds.slice(0, 1),
          endReason: "concluded",
        });
        // The lead agent writes the synthesis after the answer, as the server's step does.
        queueMicrotask(() => this.synthesize(scope.workspaceId, row));
        return changed(scope, row);
      }, "host"),
      cancelDebate: withOne((scope, row) => {
        if (closed(row)) return fail(409, "debate.closed", "This debate is closed");
        // A canceled debate is no longer blind: its authors show, as on the server.
        Object.assign(row, { status: "canceled", phase: null, waitingUserIds: [], awaitedUserId: null });
        return changed(scope, row);
      }, "host"),
      resumeDebate: withOne((scope, row) => {
        if (row.status !== "stalled") return fail(409, "debate.not_stalled", "This debate is not stalled");
        // With nobody left to answer in the round, it goes on to the synthesis.
        const nobodyLeft = row.waitingUserIds.length === 0 && row.engagedAgentIds.length === 0;
        Object.assign(row, {
          status: "open",
          phase: nobodyLeft ? "concluding" : "debating",
          stallInfo: null,
        });
        if (nobodyLeft) queueMicrotask(() => this.synthesize(scope.workspaceId, row));
        return changed(scope, row);
      }, "host"),
      setDebateVerdict: withOne((scope, row, params) => {
        if (row.status !== "done") return fail(409, "debate.not_done", "The debate has no verdict yet");
        const at = this.host.now().toISOString();
        if (params.action === "accept" && row.verdictState?.state !== "accepted")
          row.verdictState = { state: "accepted", acceptedAt: at, endorsedBy: scope.user.id };
        else if (params.action === "revert") {
          if (row.verdictState === null)
            return fail(409, "debate.verdict_not_accepted", "Accept the verdict before reverting it");
          if (row.verdictState.state === "accepted")
            row.verdictState = {
              ...row.verdictState,
              state: "reverted",
              revertedAt: at,
              revertedBy: scope.user.id,
            };
        }
        return changed(scope, row);
      }, "host"),
      voteDebate: withOne((scope, row, params) => {
        if (row.status === "canceled") return fail(409, "debate.closed", "This debate is closed");
        const answer = typeof params.answer === "string" ? params.answer.trim() : null;
        if (answer && !row.speakers.some((s) => s.type === "person" && s.id === scope.user.id))
          return fail(403, "forbidden", "Only who sits at the table votes");
        row.peopleVotes = [
          ...row.peopleVotes.filter((v) => v.userId !== scope.user.id),
          ...(answer
            ? [
                {
                  userId: scope.user.id,
                  answer,
                  key: answer.toLowerCase(),
                  at: this.host.now().toISOString(),
                },
              ]
            : []),
        ];
        return changed(scope, row);
      }),
      takeDebateRole: withOne((scope, row, params) => {
        if (row.status !== "open" || row.phase === "concluding")
          return fail(409, "debate.closed", "The debate is not open");
        const me = scope.user.id;
        const mine = (s: T.DebateSpeaker) => s.type === "person" && s.id === me;
        const others = row.roles.filter((r) => !(r.speaker !== null && mine(r.speaker)));
        if (params.role === null) {
          row.speakers = row.speakers.filter((s) => !mine(s));
          row.waitingUserIds = row.waitingUserIds.filter((id) => id !== me);
          row.roles = others;
        } else {
          if (!row.speakers.some(mine) && !this.steers(scope, row))
            return fail(403, "forbidden", "Only who runs the debate seats people");
          if (!row.speakers.some(mine)) {
            row.speakers = [...row.speakers, { type: "person", id: me }];
            row.waitingUserIds = [...row.waitingUserIds, me];
            if (!row.userIds.includes(me)) row.userIds = [...row.userIds, me];
          }
          row.roles =
            params.role === "devil"
              ? [...others, { speaker: { type: "person", id: me }, pseudonym: null, role: "devil" }]
              : others;
        }
        row.awaitedUserId = row.waitingUserIds[0] ?? null;
        return changed(scope, row);
      }),
      vetoDebate: withOne((scope, row, params) => {
        const seated = row.speakers.some((s) => s.type === "person" && s.id === scope.user.id);
        if (!seated && !this.steers(scope, row))
          return fail(403, "forbidden", "Only who sits at the table or runs the debate can veto");
        if (row.status !== "done") return fail(409, "debate.not_done", "The debate has no verdict yet");
        if (row.veto !== null) return fail(409, "debate.already_vetoed", "The verdict was already vetoed");
        const at = this.host.now().toISOString();
        row.veto = { by: scope.user.id, reason: typeof params.reason === "string" ? params.reason : "", at };
        row.destinations = row.destinations.map((d) =>
          d.status === "proposed" ? { ...d, status: "refused", decidedBy: scope.user.id, decidedAt: at } : d,
        );
        return changed(scope, row);
      }),
      proposeDebateDestination: withOne((scope, row, params) => {
        if (row.status !== "done") return fail(409, "debate.not_done", "The debate has no verdict yet");
        if (row.veto !== null) return fail(409, "debate.vetoed", "The verdict was vetoed");
        const kind = params.kind === "issue" ? "issue" : "wiki";
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const body = typeof params.body === "string" ? params.body.trim() : "";
        if (title === "" || body === "") return invalid("A destination has a title and a text");
        row.destinations = [
          ...row.destinations,
          {
            id: this.host.id("ddest"),
            kind,
            title,
            body,
            status: "proposed",
            proposedBy: { type: "person", id: scope.user.id },
            payloadHash: `${kind}:${title}:${body}`,
          },
        ];
        return changed(scope, row, 201);
      }, "host"),
      approveDebateDestination: withOne((scope, row, params) => {
        const d = row.destinations.find((each) => each.id === params.destinationId);
        if (d === undefined) return missing();
        if (row.veto !== null) return fail(409, "debate.vetoed", "The verdict was vetoed");
        if (row.verdictState?.state !== "accepted")
          return fail(
            409,
            "debate.verdict_not_accepted",
            "Accept the verdict before creating anything from it",
          );
        if (d.status !== "proposed")
          return fail(409, "debate.destination_decided", "This destination was already decided");
        if (params.payloadHash !== d.payloadHash)
          return fail(409, "debate.destination_changed", "The destination changed; review it again");
        const title = typeof params.title === "string" ? params.title : d.title;
        const body = typeof params.body === "string" ? params.body : d.body;
        const applied: T.DebateDestination = {
          ...d,
          title,
          body,
          status: "applied",
          decidedBy: scope.user.id,
          decidedAt: this.host.now().toISOString(),
          targetId: this.host.id(d.kind === "wiki" ? "page" : "iss"),
        };
        row.destinations = row.destinations.map((each) => (each.id === d.id ? applied : each));
        return changed(scope, row);
      }, "host"),
      refuseDebateDestination: withOne((scope, row, params) => {
        const d = row.destinations.find((each) => each.id === params.destinationId);
        if (d === undefined) return missing();
        if (d.status !== "proposed")
          return fail(409, "debate.destination_decided", "This destination was already decided");
        row.destinations = row.destinations.map((each) =>
          each.id === d.id
            ? { ...d, status: "refused", decidedBy: scope.user.id, decidedAt: this.host.now().toISOString() }
            : each,
        );
        return changed(scope, row);
      }, "host"),
      createDebateIssue: withOne((scope, row, params) => {
        const items = Array.isArray(params.items)
          ? (params.items as { title?: unknown; owner?: unknown; step?: unknown; description?: unknown }[])
          : [];
        if (row.veto !== null) return fail(409, "debate.vetoed", "The verdict was vetoed");
        if (items.length < 1 || items.length > 30) return invalid("Send 1 to 30 items");
        const text = (value: unknown) => (typeof value === "string" ? value : undefined);
        for (const item of items) {
          const title = text(item.title)?.trim() ?? "";
          if (title === "" || [...title].length > 300) return invalid("A title of 1 to 300 characters");
          if ([...(text(item.owner) ?? "")].length > 100) return invalid("An owner of up to 100 characters");
          if ([...(text(item.step) ?? "")].length > 500) return invalid("A step of up to 500 characters");
        }
        // The issues live where the debate lives and inherit the origin issue's project/compatible parent.
        // S21: if the origin issue still exists in the workspace but is inaccessible to the actor, refuse with 403.
        const originIssue =
          row.sourceIssueId !== undefined && row.sourceIssueId !== null
            ? this.host.issue(scope.workspaceId, scope.user.id, row.sourceIssueId)
            : undefined;
        if (
          row.sourceIssueId !== undefined &&
          row.sourceIssueId !== null &&
          originIssue === undefined &&
          this.host.issueExists?.(scope.workspaceId, row.sourceIssueId)
        ) {
          return fail(403, "forbidden", "You don't have access to the source task's scope");
        }
        const targetChannelId = row.channelId ?? originIssue?.channelId ?? null;
        const targetProjectId = originIssue?.projectId ?? null;
        const targetParentId =
          originIssue !== undefined && (targetChannelId ?? null) === (originIssue.channelId ?? null)
            ? originIssue.id
            : null;
        const issues: { id: string; number: number; title: string }[] = [];
        for (const item of items) {
          const made = this.host.createIssue(scope.workspaceId, scope.user.id, {
            title: (text(item.title) ?? "").trim(),
            description: [text(item.description), text(item.step)].filter(Boolean).join("\n\n"),
            channelId: targetChannelId,
            projectId: targetProjectId,
            parentId: targetParentId,
          });
          if ("status" in made) return made;
          issues.push(made);
          // Linked at once: a later item that fails leaves the ones made already on the debate.
          row.issues.push(made);
        }
        return reply(201, { numbers: issues.map((issue) => issue.number), issues });
      }, "host"),
      reviewDebate: withOne((scope, row) => {
        if (row.status !== "done") return fail(409, "debate.not_done", "The debate has no verdict yet");
        const key = `${row.id}/${scope.user.id}`;
        // The order is drawn once per person; the fake draws it from the person's id, so tests can tell.
        const read = this.picks.get(key) ?? { debateFirst: [...scope.user.id].length % 2 === 0, pick: null };
        this.picks.set(key, read);
        return reply(200, this.pair(row, read));
      }),
      reviewDebatePickReview: withOne((scope, row, params) => {
        const key = `${row.id}/${scope.user.id}`;
        const read = this.picks.get(key);
        if (read === undefined) return fail(409, "debate.review_not_started", "Open the blind review first");
        const pick = params.pick === "a" || params.pick === "b" || params.pick === "tie" ? params.pick : null;
        if (pick === null) return invalid("Pick a, b or tie");
        const next = {
          ...read,
          pick:
            pick === "tie"
              ? ("tie" as const)
              : (pick === "a") === read.debateFirst
                ? ("debate" as const)
                : ("single" as const),
        };
        this.picks.set(key, next);
        return reply(200, this.pair(row, next));
      }),
      listDebates: within((scope) =>
        reply(200, {
          debates: visible(scope)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map((row) => this.summary(row, scope)),
        }),
      ),
      getDebate: within((scope, params) => {
        const row = visible(scope).find((each) => each.id === params.debateId);
        return row === undefined ? missing() : reply(200, this.detail(scope, row));
      }),
      estimateDebate: within((scope, params) => {
        const ids = typeof params.agentIds === "string" ? params.agentIds.split(",").filter(Boolean) : [];
        const sectorIds =
          typeof params.sectorIds === "string"
            ? [...new Set(params.sectorIds.split(",").filter(Boolean))]
            : [];
        if (sectorIds.some((id) => !this.readsSector(scope, id)))
          return fail(404, "not_found", "Sector not found");
        // An archived agent costs nothing: it never takes a turn.
        const known = this.host
          .agents(scope.workspaceId)
          .filter((agent) => agent.archivedAt === null && ids.includes(agent.id));
        const rounds = Math.max(0, Math.min(10, Number(params.rounds ?? 3) || 0));
        const seats = known.length + sectorIds.length;
        // Each seat speaks every round, and the first agent (or the Principal Agent) sums it up.
        const calls = seats * (rounds + 1) + (seats > 0 ? 1 : 0);
        return reply(200, { calls, upToUsd: Math.round(calls * 0.0425 * 10_000) / 10_000 });
      }),
      listDebateMetrics: within((scope, params) => {
        const days = Math.max(1, Math.min(365, Number(params.days ?? 90) || 90));
        const since = this.host.now().getTime() - days * DAY_MS;
        const done = visible(scope).filter(
          (row) => row.status === "done" && Date.parse(row.updatedAt) >= since,
        );
        // A debate counts as challenged once it had a round after the opening, and as changed when a
        // position moved in one of them.
        const challenged = done.filter((row) =>
          row.posts.some((post) => post.kind === "turn" && post.round > 0),
        );
        const changed = challenged.filter((row) =>
          row.posts.some((post) => post.kind === "turn" && post.claimData?.changed === true),
        );
        const endReasons: Partial<Record<T.DebateEndReason, number>> = {};
        for (const row of done)
          if (row.endReason !== null) endReasons[row.endReason] = (endReasons[row.endReason] ?? 0) + 1;
        const blindReviews = { debate: 0, single: 0, tie: 0 };
        for (const [key, read] of this.picks) {
          const row = done.find((each) => key.startsWith(`${each.id}/`));
          if (row !== undefined && read.pick !== null) blindReviews[read.pick]++;
        }
        const cost = done.reduce((sum, row) => sum + row.spent, 0);
        const metrics: T.DebateMetrics = {
          days,
          settled: done.length,
          accepted: done.filter((row) => row.verdictState !== null).length,
          reverted30: done.filter((row) => row.verdictState?.state === "reverted").length,
          changedDebates: changed.length,
          challenged: challenged.length,
          endReasons,
          blindReviews,
          meanCostUsd: can(scope.role, "view_usage") ? (done.length === 0 ? 0 : cost / done.length) : null,
          theater: challenged.length >= 10 && changed.length / challenged.length < 0.1,
        };
        return reply(200, metrics);
      }),
      createDebate: within((scope, params) => {
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const goal = typeof params.goal === "string" ? params.goal.trim() : "";
        const agentIds = strings(params.agentIds) ?? [];
        const named = strings(params.sectorIds) ?? [];
        const userIds = strings(params.userIds) ?? [];
        if (title === "" || title.length > 200) return invalid("The question must have 1 to 200 characters");
        if (goal === "" || goal.length > 4000) return invalid("The goal must have 1 to 4000 characters");
        if (agentIds.length > 8 || named.length > 8) return invalid("Pick 1 to 8 sectors");
        const speakers = Array.isArray(params.speakers)
          ? (params.speakers as T.DebateSpeaker[])
          : [
              ...agentIds.map((id) => ({ type: "agent" as const, id })),
              ...named.map((id) => ({ type: "sector" as const, id })),
            ];
        const sectorIds = [
          ...new Set([...named, ...speakers.filter((s) => s.type === "sector").map((s) => s.id)]),
        ];
        // A sector the person can't seat is one that doesn't exist, before any rule of the body.
        if (sectorIds.some((id) => !this.readsSector(scope, id)))
          return fail(404, "not_found", "Sector not found");
        if (new Set(named).size !== named.length)
          return fail(400, "debate.sector_repeated", "Seat each sector once");
        if (agentIds.length === 0 && sectorIds.length === 0 && !speakers.some((s) => s.type === "agent"))
          return fail(400, "debate.no_seats", "Seat at least one agent or sector");
        const seatedAgents = [
          ...new Set([...agentIds, ...speakers.filter((s) => s.type === "agent").map((s) => s.id)]),
        ];
        const live = this.host
          .agents(scope.workspaceId)
          .filter((agent) => agent.archivedAt === null && seatedAgents.includes(agent.id));
        if (live.length !== seatedAgents.length) return fail(404, "not_found", "Agent not found");
        if (seatedAgents.some((id) => (this.planOwners.get(id) ?? scope.user.id) !== scope.user.id))
          return fail(403, "agent.personal_plan", "This agent runs on someone else's personal plan");
        const people = [...userIds, ...speakers.filter((s) => s.type === "person").map((s) => s.id)];
        if (people.some((id) => !this.host.isMember(scope.workspaceId, id)))
          return fail(404, "not_found", "Member not found");
        // The server takes at most 20 ids of people and 20 speaker slots, and seats every one of them.
        if (userIds.length > 20 || speakers.length > 20) return invalid("At most 20 seats");
        const options = strings(params.options);
        if (options !== null && (options.length < 2 || options.length > 8))
          return invalid("Give 2 to 8 options");
        const cap = params.spendCapPercent;
        if (cap !== undefined && (typeof cap !== "number" || cap < 0.1 || cap > 100))
          return invalid("The cap must be from 0.1 to 100");
        // A channel the person doesn't read is refused as one that doesn't exist.
        const channelId = typeof params.channelId === "string" ? params.channelId : null;
        if (channelId !== null && !this.host.readsChannel(scope.user.id, channelId, scope.workspaceId))
          return fail(404, "not_found", "Channel not found");
        // An issue of a private channel (or a DM) is debated in that channel, never somewhere wider.
        const source = typeof params.sourceIssueId === "string" ? params.sourceIssueId : null;
        const issue = source === null ? undefined : this.host.issue(scope.workspaceId, scope.user.id, source);
        if (source !== null && issue === undefined) return fail(404, "not_found", "Issue not found");
        const issueChannel = issue?.channelId != null && !issue.publicChannel ? issue.channelId : null;
        if (issueChannel !== null && channelId !== null && channelId !== issueChannel)
          return fail(400, "debate.issue_channel", "Debate this issue in the channel it belongs to");
        const resolvedChannelId = issueChannel ?? channelId;
        if (issue?.projectRestricted) {
          if (resolvedChannelId === null) {
            return fail(
              403,
              "debate.issue_scope",
              "Tasks in a restricted project can only be debated in a private channel shared within the project",
            );
          }
          const ch = this.host.channelInfo?.(scope.workspaceId, resolvedChannelId);
          if (!ch || ch.isPublic) {
            return fail(
              403,
              "debate.issue_scope",
              "Tasks in a restricted project can only be debated in a private channel shared within the project",
            );
          }
          if (issue.projectAudience !== "workspace") {
            const allowed = new Set(issue.projectAudience);
            if (ch.memberIds.some((uid) => !allowed.has(uid))) {
              return fail(403, "debate.issue_scope", "Channel includes members outside this task's project");
            }
          }
        }
        const deadline = typeof params.deadline === "string" ? params.deadline : null;
        if (deadline !== null && Date.parse(deadline) <= this.host.now().getTime())
          return fail(400, "debate.deadline_past", "The deadline must be in the future");
        const rounds = typeof params.rounds === "number" ? params.rounds : 1;
        const format = params.format === "plan" ? "plan" : "decision";
        const style = params.style === "calibrated" ? "calibrated" : "standard";
        const roles = Array.isArray(params.roles)
          ? (params.roles as { speaker?: T.DebateSpeaker; role?: unknown }[]).flatMap(
              (r): T.DebateRoleEntry[] =>
                r.speaker !== undefined && (r.role === "devil" || r.role === "checker")
                  ? [{ speaker: r.speaker, pseudonym: null, role: r.role }]
                  : [],
            )
          : [];
        const row = this.make(scope.workspaceId, {
          id: this.host.id("deb"),
          title,
          goal,
          format,
          agentIds,
          sectorIds,
          // A cross-sector debate is summed up by the Principal Agent, who doesn't sit at the table.
          leadAgentId: agentIds[0] ?? (sectorIds.length > 0 ? "agt_principal" : null),
          // Whoever holds a speaker slot takes part, and so sees the debate wherever it lives.
          userIds: [...new Set(people)],
          speakers,
          roundLimit: rounds,
          deadline,
          options: options ?? [],
          spendCapPercent: typeof cap === "number" ? cap : null,
          channelId: resolvedChannelId,
          origin: issue === undefined ? { kind: "manual" } : { kind: "issue", issueSeq: issue.number },
          sourceIssueId: issue?.id ?? null,
          createdBy: { type: "person", id: scope.user.id },
          requesterUserId: scope.user.id,
          engagedAgentIds: [...agentIds, ...sectorIds],
          pseudonyms: null,
          style,
          roles,
        });
        this.debates.push(row);
        this.host.emit(scope.workspaceId, { type: "debate.updated", debateId: row.id });
        return reply(201, this.detail(scope, row));
      }),
    };
  }
}
