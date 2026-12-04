// Unit tests for GraphCanvas layout/edge helpers, pure graph derivations (Assignments, Routines,
// Debates), and live List <-> Graph toggles in the rendered screens.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import type {
  Assignment,
  AssignmentCommand,
  AssignmentDecision,
  AssignmentPlanItem,
  DebateDetail,
  Routine,
} from "@vanr/contract";
import { newServer, renderApp } from "../../../test/app.tsx";
import { buildDebateGraph } from "../debates/DebateGraph.tsx";
import { buildAssignmentGraph } from "./assignments/AssignmentGraph.tsx";
import { buildFlowEdges, layoutPreserved, layoutWithDagre } from "./GraphCanvas.tsx";
import { buildRoutineGraph } from "./routines/RoutineGraph.tsx";

const sampleAssignment = (): Assignment => ({
  id: "asg_1",
  actionable: true,
  agentId: "agt_scout",
  ceiling: null,
  channelId: "ch_general",
  checkoutPath: null,
  closedAt: null,
  commandPolicy: "when_safe",
  createdAt: "2026-11-10T10:00:00Z",
  dueAt: null,
  executor: "agent",
  findings: [],
  goal: "Ship release notes and verify proofs",
  lastTouchedAt: null,
  limits: { dollars: null, minutes: null, steps: null },
  manageable: true,
  needsEnvironment: false,
  outcome: null,
  overdue: false,
  ownerId: "usr_ana",
  pausedAt: null,
  pending: { commands: 1, decisions: 1, joinRequests: 0, provisional: 0, reviews: 0, submissions: 0 },
  pendingJoin: false,
  pendingQuestion: null,
  plan: { done: 1, items: [], passed: 1, total: 3, version: 2, waiting: 1 },
  resumeJobs: false,
  role: "owner",
  runner: null,
  runningJobs: 0,
  stale: false,
  startedAt: "2026-11-10T10:01:00Z",
  state: "blocked_on_you",
  status: "active",
  threadId: "thr_1",
  title: "Prepare winter release",
  unseen: 0,
  usage: { dollars: 0, jobTokens: null, minutes: 3, steps: 2, unmeasuredJobs: 0 },
  waitReason: "person",
  wakeAt: null,
});

const samplePlanItems = (): AssignmentPlanItem[] => [
  {
    id: "item_1",
    createdBy: { id: "agt_scout", type: "agent" },
    criteria: "Draft changelog",
    fixes: null,
    kind: "work",
    milestone: "Beta",
    passes: true,
    stallReason: null,
    state: "done",
    status: "done",
    summary: "Changelog written",
    title: "Write changelog",
    updatedAt: "2026-11-10T10:05:00Z",
    updatedBy: { id: "agt_scout", type: "agent" },
    verdict: null,
    verifiedAt: null,
  },
  {
    id: "item_2",
    createdBy: { id: "agt_scout", type: "agent" },
    criteria: "Fix link in changelog",
    fixes: "item_1",
    kind: "fix",
    milestone: "Beta",
    passes: null,
    stallReason: null,
    state: "blocked_on_you",
    status: "blocked_on_you",
    summary: null,
    title: "Repair broken release link",
    updatedAt: "2026-11-10T10:08:00Z",
    updatedBy: { id: "agt_scout", type: "agent" },
    verdict: null,
    verifiedAt: null,
  },
  {
    id: "item_3",
    createdBy: { id: "agt_scout", type: "agent" },
    criteria: "Publish announcement",
    fixes: null,
    kind: "work",
    milestone: null,
    passes: null,
    stallReason: null,
    state: "running",
    status: "todo",
    summary: null,
    title: "Publish release",
    updatedAt: "2026-11-10T10:09:00Z",
    updatedBy: { id: null, type: "system" },
    verdict: null,
    verifiedAt: null,
  },
];

describe("GraphCanvas layout and edge styling", () => {
  test("layoutWithDagre positions connected nodes left-to-right deterministically", () => {
    const laid = layoutWithDagre(
      [
        { id: "a", data: { title: "Start" } },
        { id: "b", data: { title: "End" } },
      ],
      [{ id: "e1", source: "a", target: "b" }],
      "LR",
    );
    const a = laid.find((n) => n.id === "a");
    const b = laid.find((n) => n.id === "b");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect((b?.position.x ?? 0) > (a?.position.x ?? 0)).toBe(true);
    expect(a?.style).toEqual({ width: 248, height: 112 });
    expect(b?.style).toEqual({ width: 248, height: 112 });
  });

  test("layoutPreserved keeps exact saved coordinates and honors array-order or explicit zIndex", () => {
    const laid = layoutPreserved([
      {
        id: "g1",
        position: { x: -40, y: 12 },
        width: 500,
        height: 320,
        data: { title: "Group", isGroup: true },
      },
      { id: "n1", position: { x: 125, y: 88 }, width: 220, height: 140, data: { title: "Card" } },
      {
        id: "g2",
        position: { x: 0, y: 0 },
        width: 200,
        height: 100,
        zIndex: 5,
        data: { title: "Top", isGroup: true },
      },
    ]);
    expect(laid[0]?.position).toEqual({ x: -40, y: 12 });
    expect(laid[0]?.style).toEqual({ width: 500, height: 320 });
    expect(laid[0]?.zIndex).toBe(0);
    expect(laid[1]?.position).toEqual({ x: 125, y: 88 });
    expect(laid[1]?.style).toEqual({ width: 220, height: 140 });
    expect(laid[1]?.zIndex).toBe(1);
    expect(laid[2]?.zIndex).toBe(5);
  });

  test("buildFlowEdges uses #193 CSS custom property strokes and never animates edges", () => {
    const edges = buildFlowEdges(
      [
        { id: "e1", source: "a", target: "b", tone: "decision", sourceSide: "right", targetSide: "left" },
        { id: "e2", source: "b", target: "c", tone: "neutral", dashed: true },
      ],
      "dagre",
      "LR",
    );
    expect(edges.every((edge) => edge.animated === false)).toBe(true);
    expect(edges[0]?.style?.stroke).toBe("var(--vr-decision)");
    expect(edges[0]?.sourceHandle).toBe("source-right");
    expect(edges[0]?.targetHandle).toBe("target-left");
    expect(edges[1]?.style?.stroke).toBe("var(--vr-line-control)");
    expect(edges[1]?.style?.strokeDasharray).toBe("5 4");
  });

  test("buildFlowEdges honors fromEnd and toEnd arrowhead markers", () => {
    const edges = buildFlowEdges(
      [
        { id: "e_default", source: "a", target: "b" },
        { id: "e_both", source: "a", target: "b", fromEnd: "arrow", toEnd: "arrow" },
        { id: "e_none", source: "a", target: "b", fromEnd: "none", toEnd: "none" },
        { id: "e_start", source: "a", target: "b", fromEnd: "arrow", toEnd: "none" },
      ],
      "preserved",
      "LR",
    );
    expect(edges[0]?.markerStart).toBeUndefined();
    expect(edges[0]?.markerEnd).toBeDefined();
    expect(edges[1]?.markerStart).toBeDefined();
    expect(edges[1]?.markerEnd).toBeDefined();
    expect(edges[2]?.markerStart).toBeUndefined();
    expect(edges[2]?.markerEnd).toBeUndefined();
    expect(edges[3]?.markerStart).toBeDefined();
    expect(edges[3]?.markerEnd).toBeUndefined();
  });
});

describe("buildAssignmentGraph", () => {
  test("models milestones, fixes edges, and puts awaitingDecision strictly on human-waiting nodes", () => {
    const decisions: AssignmentDecision[] = [
      {
        id: "dec_pending",
        blocking: true,
        chosen: null,
        impact: null,
        messageId: null,
        opinions: [],
        options: ["Yes", "No"],
        question: "Approve changelog?",
        recommendation: "Yes",
        selectedAt: null,
        selectedBy: null,
        status: "pending",
        why: null,
      },
      {
        id: "dec_taken",
        blocking: false,
        chosen: "A",
        impact: null,
        messageId: null,
        opinions: [],
        options: ["A", "B"],
        question: "Already decided",
        recommendation: null,
        selectedAt: "2026-11-10T10:02:00Z",
        selectedBy: "usr_ana",
        status: "taken",
        why: null,
      },
    ];
    const commands: AssignmentCommand[] = [
      {
        id: "cmd_pending",
        always: false,
        command: "git tag v2.0",
        createdAt: "2026-11-10T10:06:00Z",
        jobId: "job_1",
        rules: [],
        state: "pending",
        tool: "shell",
      },
      {
        id: "cmd_allowed",
        always: false,
        command: "ls",
        createdAt: "2026-11-10T10:03:00Z",
        jobId: "job_1",
        rules: [],
        state: "allowed",
        tool: "shell",
      },
    ];

    const graph = buildAssignmentGraph({
      assignment: sampleAssignment(),
      planItems: samplePlanItems(),
      decisions,
      commands,
      labels: {
        assignment: "Assignment",
        milestone: "Milestone",
        kind: { work: "Plan item", fix: "Fix", change: "Change" },
        itemStatus: {
          todo: "To do",
          doing: "Doing",
          done: "Done",
          dropped: "Dropped",
          blocked_on_you: "Waiting on you",
        },
        assignmentStatus: "Working",
        progress: "1 of 3 steps",
        fixes: "fixes",
        owner: "Owner",
        assignee: "Agent",
        criteria: "Criteria",
        updatedBy: "Updated by",
        passed: "Checked",
        failedCheck: "Failed",
        decision: "Decision",
        command: "Command waiting",
        blocking: "Blocking",
        agentName: "Scout",
        ownerName: "Ana",
        actorName: (actor) => (actor.type === "agent" ? "Scout" : "Vanr"),
      },
    });

    // Root + 1 milestone ("Beta") + 3 plan items + 1 pending decision + 1 pending command = 7 nodes
    expect(graph.nodes.map((n) => n.id)).toEqual([
      "assignment:asg_1",
      "milestone:0",
      "item:item_1",
      "item:item_2",
      "item:item_3",
      "decision:dec_pending",
      "command:cmd_pending",
    ]);

    // Real fixes edge: item_2 fixes item_1 AND retains its milestone edge independently.
    const fixEdge = graph.edges.find((e) => e.source === "item:item_2" && e.target === "item:item_1");
    expect(fixEdge?.label).toBe("fixes");
    expect(fixEdge?.dashed).toBe(true);
    expect(graph.edges.some((e) => e.source === "milestone:0" && e.target === "item:item_2")).toBe(true);

    // Real milestone grouping: assignment -> milestone:0 -> item_1 (not invented item_1 -> item_3!),
    // and item_3 (neither milestone nor fix) connects from assignment root.
    expect(graph.edges.some((e) => e.source === "milestone:0" && e.target === "item:item_1")).toBe(true);
    expect(graph.edges.some((e) => e.source === "assignment:asg_1" && e.target === "item:item_3")).toBe(true);
    expect(graph.edges.some((e) => e.source === "item:item_1" && e.target === "item:item_3")).toBe(false);

    // Strict #193 amber rail: ONLY blocked_on_you item, pending decision, and pending command
    const awaitingIds = graph.nodes.filter((n) => n.data.awaitingDecision).map((n) => n.id);
    expect(awaitingIds).toEqual(["item:item_2", "decision:dec_pending", "command:cmd_pending"]);
  });
});

describe("buildRoutineGraph", () => {
  test("models strictly triggers -> agent -> target without invented intermediate steps", () => {
    const routine: Routine = {
      id: "rtn_1",
      active: true,
      agentId: "agt_scout",
      createdAt: "2026-11-01T00:00:00Z",
      createdBy: "usr_ana",
      draft: null,
      lastRun: null,
      name: "Morning digest",
      nextFireAt: null,
      pausedReason: null,
      policy: {
        alert: "dm",
        maxCostUsd: 1,
        maxMinutes: 5,
        maxSteps: 10,
        missed: "skip",
        missedWindowMin: 15,
        overlap: "skip",
        pauseAfterFailures: 3,
        retries: 1,
        review: true,
      },
      prompt: "Summarize new issues",
      recentFires: [],
      running: false,
      target: { kind: "channel", channelId: "ch_ops" },
      trigger: { kind: "webhook" },
      triggers: [
        { kind: "schedule", rule: { freq: "daily", times: ["09:00"], timezone: "UTC" } },
        { kind: "webhook" },
      ],
      version: 2,
      webhookHasSecret: true,
      webhookUrl: "https://example.test/hook",
    };

    const graph = buildRoutineGraph(routine, {
      trigger: "Trigger",
      agent: "Agent",
      target: "Destination",
      triggersEdge: "triggers",
      deliversEdge: "delivers to",
      agentName: "Scout",
      statusLabel: "Active",
      versionLabel: "Version 2",
      instructionLabel: "Instruction",
      policyLabel: "Policy",
      reviewOnLabel: "Approval required before writes",
      triggerLabel: (tr) => (tr.kind === "webhook" ? "Webhook" : "Daily 09:00"),
      targetLabel: "In #ops",
    });

    expect(graph.nodes.map((n) => n.id)).toEqual([
      "trigger:0",
      "trigger:1",
      "agent:agt_scout",
      "target:rtn_1",
    ]);
    expect(graph.edges.map((e) => `${e.source}->${e.target}`)).toEqual([
      "trigger:0->agent:agt_scout",
      "trigger:1->agent:agt_scout",
      "agent:agt_scout->target:rtn_1",
    ]);
    // Routine configuration itself never carries the human-waiting amber bar.
    expect(graph.nodes.some((n) => n.data.awaitingDecision)).toBe(false);
  });
});

describe("buildDebateGraph", () => {
  test("preserves anonymity while blind and marks only human turns & pending verdict with awaitingDecision", () => {
    const debate: DebateDetail = {
      id: "deb_1",
      agentIds: ["agt_scout"],
      anonymous: true,
      awaitedUserId: "usr_ana",
      calibration: null,
      channelId: "ch_general",
      createdAt: "2026-11-10T10:00:00Z",
      createdBy: { id: "usr_ana", type: "person" },
      deadline: null,
      destinations: [],
      endReason: null,
      engagedAgentIds: ["agt_scout"],
      format: "decision",
      goal: "Pick the database index",
      issues: [],
      leadAgentId: "agt_scout",
      leadUserId: "usr_ana",
      options: ["HNSW", "IVFFlat"],
      origin: null,
      peopleMajority: null,
      peopleVotes: [],
      phase: "human_turn",
      posts: [
        {
          id: "post_a0",
          author: null,
          body: "HNSW gives better recall.",
          claimData: {
            answer: "HNSW",
            changed: false,
            confidence: 0.85,
            evidence: [],
            key: "hnsw",
            reason: "",
          },
          createdAt: "2026-11-10T10:01:00Z",
          kind: "turn",
          meta: {},
          pseudonym: "A",
          replyTo: null,
          round: 0,
          runId: null,
          wantsExtraRound: false,
        },
        {
          id: "post_a1",
          author: null,
          body: "Switching after checking memory footprint.",
          claimData: {
            answer: "IVFFlat",
            changed: true,
            confidence: 0.7,
            evidence: ["bench"],
            key: "ivfflat",
            reason: "Lower RAM",
          },
          createdAt: "2026-11-10T10:03:00Z",
          kind: "turn",
          meta: {},
          pseudonym: "A",
          replyTo: "post_a0",
          round: 1,
          runId: null,
          wantsExtraRound: false,
        },
      ],
      pseudonyms: null,
      requesterUserId: "usr_ana",
      roles: [],
      round: 1,
      roundLimit: 2,
      sealedCount: 0,
      speakers: [
        { id: "agt_scout", type: "agent" },
        { id: "usr_ana", type: "person" },
      ],
      spendCapPercent: null,
      spendCapUsd: null,
      spentUsd: null,
      stallInfo: null,
      status: "open",
      style: "standard",
      synthesis: null,
      title: "Which vector index?",
      track: {
        roundLimit: [
          { round: 0, posts: ["post_a0"], majority: null },
          { round: 1, posts: ["post_a1"], majority: null },
        ],
        synthesis: null,
      },
      updatedAt: "2026-11-10T10:03:00Z",
      userIds: ["usr_ana"],
      verdictState: null,
      veto: null,
      waitingUserIds: ["usr_ana"],
    };

    const labels: Parameters<typeof buildDebateGraph>[1] = {
      question: "Question",
      participant: "Participant",
      roundName: (r) => (r === 0 ? "Opening" : `Round ${r}`),
      speakerName: (post) => (post.author ? "Ana" : `Participant ${post.pseudonym}`),
      seatName: (seat) => (seat.type === "agent" ? "Scout" : "Ana"),
      skipped: "Skipped",
      noAnswer: "No answer",
      confidence: (p) => `${p}% sure`,
      changedEdge: "changed",
      changedReason: (r) => `Changed: ${r}`,
      changedBare: "Changed",
      replyEdge: "reply",
      outcome: "Outcome",
      verdictPending: "Pending verdict",
      verdictAccepted: "Accepted",
      verdictReverted: "Reverted",
      verdictVetoed: "Vetoed",
      destination: "Destination",
      destinationStatus: { proposed: "Proposed", applied: "Created", refused: "Refused" },
      issue: "Issue",
      majorityLabel: "Majority",
      majorityText: () => "No votes",
    };
    const graph = buildDebateGraph(debate, labels);

    // Blind agent participant MUST NOT leak agentId ("agt_scout") or real name ("Scout")!
    const blindParticipant = graph.nodes.find((n) => n.id === "participant:letter:A");
    expect(blindParticipant?.data.title).toBe("Participant A");
    expect(blindParticipant?.data.agent).toBeUndefined();
    expect(blindParticipant?.data.letter).toBe("A");

    // Person in waitingUserIds has awaitingDecision: true; nothing else does while open.
    expect(graph.nodes.filter((n) => n.data.awaitingDecision).map((n) => n.id)).toEqual([
      "participant:person:usr_ana",
    ]);

    // Position progression & reply edges exist.
    expect(
      graph.edges.some(
        (e) => e.source === "post:post_a0" && e.target === "post:post_a1" && e.label === "changed",
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (e) => e.source === "post:post_a1" && e.target === "post:post_a0" && e.label === "reply",
      ),
    ).toBe(true);

    // S6: visible comment replies & chains targeting plotted posts preserve blind anonymity.
    const base = debate.posts[0];
    if (base === undefined) throw new Error("expected first post");
    const c1 = {
      ...base,
      id: "post_c1",
      kind: "comment" as const,
      author: null,
      pseudonym: "B",
      claimData: null,
      replyTo: "post_a0",
      body: "c1",
    };
    const c2 = {
      ...c1,
      id: "post_c2",
      author: { type: "person" as const, id: "usr_ana" },
      pseudonym: null,
      replyTo: "post_c1",
      body: "c2",
    };
    const replyGraph = buildDebateGraph({ ...debate, posts: [...debate.posts, c1, c2] }, labels);
    const blindReply = replyGraph.nodes.find((n) => n.id === "post:post_c1");
    expect([blindReply?.data.title, blindReply?.data.agent, blindReply?.data.letter]).toEqual([
      "Participant B",
      undefined,
      "B",
    ]);
    const replyPairs = replyGraph.edges.map((e) => `${e.source}->${e.target}`);
    expect(replyPairs).toContain("post:post_c1->post:post_a0");
    expect(replyPairs).toContain("post:post_c2->post:post_c1");

    // S5: early-concluded debate with zero recorded rounds renders synthesis/outcome and pending verdict.
    const earlyGraph = buildDebateGraph(
      {
        ...debate,
        status: "done",
        posts: [],
        track: { roundLimit: [], synthesis: null },
        synthesis: {
          format: "decision",
          revision: 1,
          structured: { decision: "Keep HNSW", summary: "Closed early." },
        },
      },
      labels,
    );
    const outcome = earlyGraph.nodes.find((n) => n.id === "outcome:deb_1");
    expect([outcome?.data.title, outcome?.data.badge, outcome?.data.awaitingDecision]).toEqual([
      "Keep HNSW",
      "Pending verdict",
      true,
    ]);
    const earlyPairs = earlyGraph.edges.map((e) => `${e.source}->${e.target}`);
    expect(earlyPairs).toContain("seat:agent:agt_scout->outcome:deb_1");
    expect(earlyPairs).toContain("seat:person:usr_ana->outcome:deb_1");
  });
});

describe("List/Graph screen toggles", () => {
  test("assignment page toggles between List and Graph views", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    const mode = screen.getByRole("group", { name: "View mode" });
    expect(within(mode).getByRole("button", { name: "List" }).getAttribute("aria-pressed")).toBe("true");
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    expect(within(mode).getByRole("button", { name: "Graph" }).getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByRole("region", { name: "Assignment graph" })).toBeDefined();
    await app.user.click(within(mode).getByRole("button", { name: "List" }));
    expect(await screen.findByRole("region", { name: "Assignment" })).toBeDefined();
  });

  test("routine details toggles between List and Graph views", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/routines",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Routines" });
    const card = within(screen.getByRole("article", { name: "Morning digest" }));
    await app.user.click(card.getByRole("button", { name: "Details of Morning digest" }));
    const mode = card.getByRole("group", { name: "View mode" });
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    expect(await card.findByRole("region", { name: "Routine flow graph" })).toBeDefined();
  });

  test("debate page toggles between List and Graph views", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/debates",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Debates" });
    const links = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href")?.includes("/debates/"));
    const firstLink = links[0];
    expect(firstLink).toBeDefined();
    if (firstLink !== undefined) await app.user.click(firstLink);
    const mode = await screen.findByRole("group", { name: "View mode" });
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    expect(await screen.findByRole("region", { name: "Debate flow graph" })).toBeDefined();
  });

  test("assignment Graph view stays subscribed to channel realtime updates", async () => {
    const server = newServer();
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    await waitFor(() => expect(server.openSockets().length).toBe(1));
    const socket = server.openSockets()[0];
    expect(socket).toBeDefined();
    const mode = screen.getByRole("group", { name: "View mode" });
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    await screen.findByRole("region", { name: "Assignment graph" });

    // Switching to Graph view must NOT unsubscribe from the assignment's channel.
    const paper = server.assignments.assignments.find((each) => each.id === "asg_paper");
    expect(paper).toBeDefined();
    const unsubs = (socket?.sent ?? []).filter((entry) => {
      const msg = (typeof entry === "string" ? JSON.parse(entry) : entry) as {
        type?: string;
        channelId?: string;
      };
      return msg.type === "unsubscribe" && msg.channelId === paper?.channelId;
    });
    expect(unsubs).toEqual([]);

    const beforeCalls = server.calls.filter((call) => call.method === "getAssignment").length;
    if (paper !== undefined) {
      paper.title = "Restock the paper room (live)";
      await act(async () => {
        server.emit("workspace_birchwood", {
          type: "assignment.updated",
          assignmentId: paper.id,
          threadId: paper.threadId,
        });
      });
    }
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "getAssignment").length).toBeGreaterThan(
        beforeCalls,
      ),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Restock the paper room (live)" }),
    ).toBeDefined();
  });

  test("assignment Graph view surfaces decision/command fetch errors with a working retry", async () => {
    const server = newServer();
    server.force(
      "listAssignmentDecisions",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
    );
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    await app.user.click(
      within(screen.getByRole("group", { name: "View mode" })).getByRole("button", { name: "Graph" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("What waits on you could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Assignment graph" })).toBeDefined();
  });

  test("debate preserves unsent PeopleVote draft across List <-> Graph toggles", async () => {
    const server = newServer();
    const debate = server.debates.debates.find((each) => each.id === "deb_logo");
    debate?.speakers.push({ type: "person", id: "usr_ana" });
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/debates/deb_logo",
      signedInAs: "usr_ana",
      server,
    });
    const vote = within(await screen.findByRole("region", { name: "The people's vote" }));
    const field = vote.getByRole("textbox", { name: "Your vote" });
    await app.user.type(field, "Round mark");

    const mode = screen.getByRole("group", { name: "View mode" });
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    await screen.findByRole("region", { name: "Debate flow graph" });
    await app.user.click(within(mode).getByRole("button", { name: "List" }));

    const after = within(screen.getByRole("region", { name: "The people's vote" })).getByRole("textbox", {
      name: "Your vote",
    });
    expect((after as HTMLInputElement).value).toBe("Round mark");
  });

  test("routine details keeps in-flight Webhook secret creation mounted across List <-> Graph toggles", async () => {
    const server = newServer();
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/routines",
      signedInAs: "usr_ana",
      server,
    });
    await screen.findByRole("heading", { level: 1, name: "Routines" });
    const card = within(screen.getByRole("article", { name: "Invoice watcher" }));
    await app.user.click(card.getByRole("button", { name: "Details of Invoice watcher" }));

    const held = server.hold("createRoutineWebhookSecret");
    await app.user.click(card.getByRole("button", { name: "Make a secret" }));
    // Toggle to Graph while the secret creation request is still in-flight.
    await app.user.click(
      within(card.getByRole("group", { name: "View mode" })).getByRole("button", { name: "Graph" }),
    );
    await card.findByRole("region", { name: "Routine flow graph" });
    held.release();
    // Webhook stayed mounted, so the one-time secret dialog still appears and is never lost!
    expect(await screen.findByRole("dialog", { name: "The webhook's secret" })).toBeDefined();
  });

  test("assignment preserves unsaved Settings input across List <-> Graph toggles and supports keyboard node inspection", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    await app.user.click(screen.getByRole("tab", { name: "Settings" }));
    const minutes = await screen.findByRole("textbox", { name: /Minutes/i });
    await app.user.clear(minutes);
    await app.user.type(minutes, "45");

    const mode = screen.getByRole("group", { name: "View mode" });
    await app.user.click(within(mode).getByRole("button", { name: "Graph" }));
    const graphRegion = await screen.findByRole("region", { name: "Assignment graph" });

    // S3: Enter/Space opens inspector; Escape from inside inspector or node closes it without
    // reaching document-level Escape listeners (e.g. Radix Dialog) and restores node focus.
    const node = graphRegion.querySelector<HTMLElement>(".react-flow__node[data-id]");
    expect(node).not.toBeNull();
    let docEscapes = 0;
    const onDocEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") docEscapes++;
    };
    document.addEventListener("keydown", onDocEscape, { capture: true });
    document.addEventListener("keydown", onDocEscape);
    try {
      node?.focus();
      await app.user.keyboard("{Enter}");
      const inspector = await screen.findByRole("complementary", { name: "Selected node" });
      within(inspector).getByRole("button", { name: "Close details" }).focus();
      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("complementary", { name: "Selected node" })).toBeNull());
      expect(document.activeElement).toBe(node);
      expect(docEscapes).toBe(0);

      // Once closed, a subsequent Escape propagates normally to document listeners.
      await app.user.keyboard("{Escape}");
      expect(docEscapes).toBe(2);

      // Space re-opens inspector and Escape from the node closes it while stopping propagation.
      node?.focus();
      await app.user.keyboard(" ");
      expect(await screen.findByRole("complementary", { name: "Selected node" })).toBeDefined();
      await app.user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("complementary", { name: "Selected node" })).toBeNull());
      expect(docEscapes).toBe(2);
    } finally {
      document.removeEventListener("keydown", onDocEscape, { capture: true });
      document.removeEventListener("keydown", onDocEscape);
    }

    // S2: switching back to List keeps the unsaved Settings minutes value intact.
    await app.user.click(within(mode).getByRole("button", { name: "List" }));
    const after = await screen.findByRole("textbox", { name: /Minutes/i });
    expect((after as HTMLInputElement).value).toBe("45");
  });
});
