// Unit tests for GraphCanvas layout/edge helpers, pure graph derivations (Assignments, Routines,
// Debates), live List <-> Graph toggles in the rendered screens, and the controlled editable mode.
import { describe, expect, test } from "bun:test";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QUERY_RETRIES } from "@vanr/client/react";
import type {
  Assignment,
  AssignmentCommand,
  AssignmentDecision,
  AssignmentPlanItem,
  DebateDetail,
  Routine,
} from "@vanr/contract";
import { useState } from "react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { LocaleProvider } from "../../i18n/react.tsx";
import { memoryStore } from "../../platform/storage.ts";
import { buildDebateGraph } from "../debates/DebateGraph.tsx";
import { buildAssignmentGraph } from "./assignments/AssignmentGraph.tsx";
import {
  buildFlowEdges,
  canConnect,
  GraphCanvas,
  type GraphEdgeInput,
  type GraphEditConfig,
  type GraphNodeInput,
  layoutPreserved,
  layoutWithDagre,
} from "./GraphCanvas.tsx";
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
  test("assignment page opens its map as a sub-view, and its back button returns", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    await app.user.click(screen.getByRole("button", { name: "See it as a map" }));
    expect(await screen.findByRole("region", { name: "Assignment graph" })).toBeDefined();
    expect(app.address()).toBe("/workspace/workspace_birchwood/assignments/asg_paper?view=map");
    await app.user.click(screen.getByRole("button", { name: "Restock the paper room" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Restock the paper room" })).toBeDefined();
  });

  test("a routine opens its graph and goes back to its details", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/routines",
      signedInAs: "usr_ana",
    });
    await app.user.click(await screen.findByRole("link", { name: "Morning digest" }));
    const routine = within(await screen.findByRole("region", { name: "Morning digest" }));
    await app.user.click(routine.getByRole("link", { name: "See it as a graph" }));
    expect(await screen.findByRole("region", { name: "Routine flow graph" })).toBeDefined();
    expect(app.address()).toBe("/workspace/workspace_birchwood/routines?routine=rtn_digest&view=graph");
    await app.user.click(screen.getByRole("link", { name: "Morning digest" }));
    expect(await screen.findByRole("region", { name: "Morning digest" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Routine flow graph" }) === null).toBe(true);
  });

  test("debate page opens its graph and goes back to the page", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/debates",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Debates" });
    await app.user.click(screen.getByRole("link", { name: /^Which logo goes on the new sign\?/ }));
    await screen.findByRole("heading", { level: 1, name: "Which logo goes on the new sign?" });
    await app.user.click(screen.getByRole("link", { name: "See it as a graph" }));
    expect(await screen.findByRole("region", { name: "Debate flow graph" })).toBeDefined();
    expect(screen.queryByRole("link", { name: "See it as a graph" }) === null).toBe(true);
    await app.user.click(screen.getByRole("link", { name: "Which logo goes on the new sign?" }));
    expect(await screen.findByRole("link", { name: "See it as a graph" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Debate flow graph" }) === null).toBe(true);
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
    await app.user.click(screen.getByRole("button", { name: "See it as a map" }));
    await screen.findByRole("region", { name: "Assignment graph" });

    // Opening the map must NOT unsubscribe from the assignment's channel.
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
    // The map's way back carries the assignment's name, read again.
    expect(await screen.findByRole("button", { name: "Restock the paper room (live)" })).toBeDefined();
  });

  test("assignment Graph view surfaces decision/command fetch errors with a working retry", async () => {
    const server = newServer();
    server.force(
      "listAssignmentDecisions",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
    );
    // Straight to the map, as from its address: the page's own cards would read the decisions first.
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper?view=map",
      signedInAs: "usr_ana",
      server,
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("What waits on you could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Assignment graph" })).toBeDefined();
  });

  test("debate keeps an unsent people's vote across going to the graph and back", async () => {
    const server = newServer();
    const debate = server.debates.debates.find((each) => each.id === "deb_logo");
    debate?.speakers.push({ type: "person", id: "usr_ana" });
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/debates/deb_logo",
      signedInAs: "usr_ana",
      server,
    });
    const vote = within(await screen.findByRole("form", { name: "The people's vote" }));
    await app.user.type(vote.getByRole("textbox", { name: "Your vote" }), "Round mark");

    await app.user.click(screen.getByRole("link", { name: "See it as a graph" }));
    await screen.findByRole("region", { name: "Debate flow graph" });
    expect(screen.queryByRole("form", { name: "The people's vote" }) === null).toBe(true);
    await app.user.click(screen.getByRole("link", { name: "Which logo goes on the new sign?" }));

    const back = within(await screen.findByRole("form", { name: "The people's vote" }));
    expect((back.getByRole("textbox", { name: "Your vote" }) as HTMLInputElement).value).toBe("Round mark");
  });

  test("a webhook secret being made isn't lost when the routine goes to its graph and back", async () => {
    const server = newServer();
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/routines",
      signedInAs: "usr_ana",
      server,
    });
    await app.user.click(await screen.findByRole("link", { name: "Invoice watcher" }));
    const routine = within(await screen.findByRole("region", { name: "Invoice watcher" }));

    const held = server.hold("createRoutineWebhookSecret");
    await app.user.click(routine.getByRole("button", { name: "Make a secret" }));
    // To the graph while the secret is still being made: the view that asked for it is gone.
    await app.user.click(routine.getByRole("link", { name: "See it as a graph" }));
    await screen.findByRole("region", { name: "Routine flow graph" });
    held.release();
    // The screen holds the secret above its views: it is shown once, on the graph.
    const shown = within(await screen.findByRole("dialog", { name: "The webhook's secret" }));
    expect(shown.getByText(/^whsec_/)).toBeDefined();
    // And back on the routine, the secret it made is there.
    await app.user.click(shown.getByRole("button", { name: "Close" }));
    await app.user.click(screen.getByRole("link", { name: "Invoice watcher" }));
    const back = within(await screen.findByRole("region", { name: "Invoice watcher" }));
    expect(await back.findByText("Made")).toBeDefined();
    expect(back.getByRole("button", { name: "Replace the secret" })).toBeDefined();
  });

  test("assignment keeps unsaved settings input across the map and back, and supports keyboard node inspection", async () => {
    const app = await renderApp({
      path: "/workspace/workspace_birchwood/assignments/asg_paper",
      signedInAs: "usr_ana",
    });
    await screen.findByRole("heading", { level: 1, name: "Restock the paper room" });
    await app.user.click(screen.getByRole("button", { name: "How it runs" }));
    const minutes = await screen.findByRole("textbox", { name: /Minutes/i });
    await app.user.clear(minutes);
    await app.user.type(minutes, "45");

    // Back to the assignment, then to its map: the settings view is gone from the page meanwhile.
    await app.user.click(screen.getByRole("button", { name: "Restock the paper room" }));
    await app.user.click(await screen.findByRole("button", { name: "See it as a map" }));
    const graphRegion = await screen.findByRole("region", { name: "Assignment graph" });
    expect(screen.queryByRole("textbox", { name: /Minutes/i }) === null).toBe(true);

    // S3: Enter/Space opens inspector; Escape from inside inspector or node closes it without
    // reaching document-level Escape listeners (e.g. Radix Dialog) and restores node focus.
    const node = graphRegion.querySelector<HTMLElement>(".react-flow__node[data-id]");
    expect(node === null).toBe(false);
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
      await waitFor(() =>
        expect(screen.queryByRole("complementary", { name: "Selected node" }) === null).toBe(true),
      );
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
      await waitFor(() =>
        expect(screen.queryByRole("complementary", { name: "Selected node" }) === null).toBe(true),
      );
      expect(docEscapes).toBe(2);
    } finally {
      document.removeEventListener("keydown", onDocEscape, { capture: true });
      document.removeEventListener("keydown", onDocEscape);
    }

    // S2: back from the map to how it runs, the unsaved minutes are still there.
    await app.user.click(screen.getByRole("button", { name: "Restock the paper room" }));
    await app.user.click(await screen.findByRole("button", { name: "How it runs" }));
    const after = await screen.findByRole("textbox", { name: /Minutes/i });
    expect((after as HTMLInputElement).value).toBe("45");
  });
});

const PALETTE: GraphEditConfig["palette"] = [
  { kind: "agent", label: "Agent task", data: { title: "Agent task", eyebrow: "agent_task" } },
  { kind: "wait", label: "Wait", data: { title: "Wait", eyebrow: "wait_duration" } },
];

const LABELS: GraphEditConfig["labels"] = {
  addFirst: "Add first step",
  toolbar: "Edit steps",
  undo: "Undo",
  redo: "Redo",
  remove: "Delete selection",
};

type Graph = { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; revision?: number };

/** An editable GraphCanvas owned by a parent that applies every change, recording each one. */
async function openEditor(initial: Graph) {
  const changes: Graph[] = [];
  let setOutside: (graph: Graph) => void = () => {};
  function Owner() {
    const [graph, setGraph] = useState(initial);
    setOutside = setGraph;
    return (
      <GraphCanvas
        ariaLabel="Process flow"
        nodes={graph.nodes}
        edges={graph.edges}
        revision={graph.revision}
        editable={{
          palette: PALETTE,
          labels: LABELS,
          onGraphChange: (nodes, edges) => {
            changes.push({ nodes, edges });
            setGraph((owned) => ({ ...owned, nodes, edges }));
          },
        }}
      />
    );
  }
  const user = userEvent.setup();
  const view = await act(async () =>
    render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <Owner />
      </LocaleProvider>,
    ),
  );
  const region = await screen.findByRole("region", { name: "Process flow" });
  const node = (id: string) => {
    const el = region.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    if (el === null) throw new Error(`no node ${id}`);
    return el;
  };
  const handle = (id: string, handleId: string) => {
    const el = node(id).querySelector<HTMLElement>(`.react-flow__handle[data-handleid="${handleId}"]`);
    if (el === null) throw new Error(`no handle ${handleId} on ${id}`);
    return el;
  };
  const replace = (graph: Graph) => act(async () => setOutside(graph));
  return { view, user, region, changes, node, handle, replace, last: () => changes.at(-1) };
}

const twoSteps = (): Graph => ({
  nodes: [
    { id: "a", data: { title: "Draft" } },
    { id: "b", data: { title: "Review" } },
  ],
  edges: [],
});

describe("GraphCanvas editable mode", () => {
  test("canConnect rejects self-loops, duplicates and cycles", () => {
    const edges: GraphEdgeInput[] = [
      { id: "e1", source: "a", target: "b" },
      { id: "e2", source: "b", target: "c" },
    ];
    expect(canConnect(edges, "a", "a")).toBe(false);
    expect(canConnect(edges, "a", "b")).toBe(false);
    expect(canConnect(edges, "c", "a")).toBe(false);
    expect(canConnect(edges, "b", "a")).toBe(false);
    expect(canConnect(edges, "a", "c")).toBe(true);
    expect(canConnect(edges, "c", "d")).toBe(true);
  });

  test("without editable the canvas stays read-only: hidden fixed handles, fixed nodes, no edit toolbar", async () => {
    const view = await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <GraphCanvas
            ariaLabel="Saved canvas"
            layout="preserved"
            nodes={[
              { id: "a", data: { title: "Left" }, position: { x: -40, y: 300 } },
              { id: "b", data: { title: "Right" }, position: { x: 420, y: 12 } },
            ]}
            edges={[{ id: "e1", source: "a", target: "b", sourceSide: "right", targetSide: "left" }]}
          />
        </LocaleProvider>,
      ),
    );
    const region = await screen.findByRole("region", { name: "Saved canvas" });
    expect(view.container.querySelector(".work-graph--editable")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: LABELS.toolbar })).toBeNull();
    const a = region.querySelector<HTMLElement>('.react-flow__node[data-id="a"]');
    const b = region.querySelector<HTMLElement>('.react-flow__node[data-id="b"]');
    expect(a?.style.transform).toBe("translate(-40px,300px)");
    expect(b?.style.transform).toBe("translate(420px,12px)");
    expect(a?.classList.contains("draggable")).toBe(false);
    const handles = [...region.querySelectorAll(".react-flow__handle")];
    expect(handles.length).toBe(16);
    expect(handles.some((handle) => handle.classList.contains("connectable"))).toBe(false);
  });

  test("without editable an empty graph still shows only the empty message", async () => {
    await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <GraphCanvas ariaLabel="Saved canvas" nodes={[]} edges={[]} />
        </LocaleProvider>,
      ),
    );
    expect(await screen.findByText("Nothing to show in the graph yet.")).toBeDefined();
    expect(screen.queryByRole("region", { name: "Saved canvas" })).toBeNull();
  });

  test("an empty editable graph renders the canvas and adds the first step from the palette", async () => {
    const editor = await openEditor({ nodes: [], edges: [] });
    expect(editor.view.container.querySelector(".work-graph--editable")).not.toBeNull();
    const start = screen.getByRole("group", { name: "Add first step" });
    expect(screen.getByRole("toolbar", { name: "Edit steps" })).toBeDefined();
    expect(
      within(screen.getByRole("toolbar", { name: "Edit steps" })).queryByRole("button", { name: "Wait" }),
    ).toBeNull();

    await editor.user.click(within(start).getByRole("button", { name: "Wait" }));

    expect(editor.changes).toEqual([
      {
        nodes: [{ id: "wait-1", data: PALETTE[1]?.data ?? { title: "" }, position: { x: 0, y: 0 } }],
        edges: [],
      },
    ]);
    expect(screen.queryByRole("group", { name: "Add first step" })).toBeNull();
    expect(editor.node("wait-1").style.transform).toBe("translate(0px,0px)");
    const toolbar = screen.getByRole("toolbar", { name: "Edit steps" });
    await editor.user.click(within(toolbar).getByRole("button", { name: "Agent task" }));
    expect(editor.last()?.nodes.map((node) => [node.id, node.position])).toEqual([
      ["wait-1", { x: 0, y: 0 }],
      ["agent-1", { x: 248 + 64, y: 0 }],
    ]);
  });

  test("adding a step to a laid-out graph keeps every shown position and the edges", async () => {
    const initial: Graph = { ...twoSteps(), edges: [{ id: "e1", source: "a", target: "b" }] };
    const [a, b] = layoutWithDagre(initial.nodes, initial.edges, "LR").map((n) => n.position);
    if (a === undefined || b === undefined) throw new Error("layout lost a node");
    expect(b.x > a.x).toBe(true);
    const editor = await openEditor(initial);
    await editor.user.click(screen.getByRole("button", { name: "Agent task" }));

    expect(editor.last()).toEqual({
      nodes: [
        { id: "a", data: { title: "Draft" }, position: a },
        { id: "b", data: { title: "Review" }, position: b },
        { id: "agent-1", data: PALETTE[0]?.data ?? { title: "" }, position: { x: b.x + 248 + 64, y: b.y } },
      ],
      edges: initial.edges,
    });
    expect(editor.node("a").style.transform).toBe(`translate(${a.x}px,${a.y}px)`);
  });

  test("connecting handles adds an edge and rejects self-loops and cycles", async () => {
    const editor = await openEditor(twoSteps());
    expect(editor.handle("a", "source-right").classList.contains("connectable")).toBe(true);

    await editor.user.click(editor.handle("a", "source-right"));
    await editor.user.click(editor.handle("b", "target-left"));
    expect(editor.changes.length).toBe(1);
    expect(editor.last()?.edges).toEqual([
      { id: "edge-1", source: "a", target: "b", sourceSide: "right", targetSide: "left" },
    ]);

    await editor.user.click(editor.handle("a", "source-bottom"));
    await editor.user.click(editor.handle("a", "target-top"));
    await editor.user.click(editor.handle("b", "source-right"));
    await editor.user.click(editor.handle("a", "target-left"));
    await editor.user.click(editor.handle("a", "source-bottom"));
    await editor.user.click(editor.handle("b", "target-top"));
    expect(editor.changes.length).toBe(1);
  });

  test("dragging or nudging a step emits its new position and keeps the others", async () => {
    const editor = await openEditor(twoSteps());
    const [a, b] = layoutWithDagre(twoSteps().nodes, [], "LR").map((n) => n.position);
    if (a === undefined || b === undefined) throw new Error("layout lost a node");
    const mouse = (target: EventTarget, type: string, x: number, y: number) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: 1,
      });
      Object.defineProperty(event, "view", { value: window });
      act(() => {
        target.dispatchEvent(event);
      });
    };
    mouse(editor.node("b"), "mousedown", 10, 10);
    mouse(window, "mousemove", 20, 20);
    mouse(window, "mousemove", 70, 50);
    expect(editor.changes.length).toBe(0);
    mouse(window, "mouseup", 70, 50);

    expect(editor.changes.length).toBe(1);
    const moved = { x: b.x + 50, y: b.y + 30 };
    expect(editor.last()?.nodes.map((node) => [node.id, node.position])).toEqual([
      ["a", a],
      ["b", moved],
    ]);
    expect(editor.node("b").style.transform).toBe(`translate(${moved.x}px,${moved.y}px)`);
    await editor.user.click(screen.getByRole("button", { name: "Undo" }));
    expect(editor.last()?.nodes.map((node) => node.position)).toEqual([a, b]);
    await editor.user.click(screen.getByRole("button", { name: "Redo" }));

    editor.node("a").focus();
    await editor.user.keyboard("{Enter}{ArrowRight}");
    expect(editor.last()?.nodes.map((node) => [node.id, node.position])).toEqual([
      ["a", { x: a.x + 5, y: a.y }],
      ["b", moved],
    ]);
  });

  test("undo and redo emit the whole graph, from the buttons and the keyboard", async () => {
    const editor = await openEditor(twoSteps());
    const undo = () => screen.getByRole("button", { name: "Undo" });
    const redo = () => screen.getByRole("button", { name: "Redo" });
    expect(undo().hasAttribute("disabled")).toBe(true);
    expect(redo().hasAttribute("disabled")).toBe(true);

    await editor.user.click(screen.getByRole("button", { name: "Agent task" }));
    const added = editor.last();
    await editor.user.click(undo());
    const restored = editor.last();
    expect(restored?.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(restored?.nodes.every((node) => node.position !== undefined)).toBe(true);
    expect(redo().hasAttribute("disabled")).toBe(false);
    await editor.user.click(redo());
    expect(editor.last()).toEqual(added);

    editor.node("a").focus();
    await editor.user.keyboard("{Control>}z{/Control}");
    expect(editor.last()).toEqual(restored);
    await editor.user.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(editor.last()).toEqual(added);
    await editor.user.keyboard("{Meta>}z{/Meta}");
    expect(editor.last()).toEqual(restored);
    await editor.user.keyboard("{Control>}y{/Control}");
    expect(editor.last()).toEqual(added);

    await editor.user.keyboard("{Control>}z{/Control}");
    await editor.user.click(screen.getByRole("button", { name: "Wait" }));
    expect(redo().hasAttribute("disabled")).toBe(true);
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "b", "wait-1"]);
  });

  test("Delete and Backspace remove the selected step and its edges, but not while typing", async () => {
    const editor = await openEditor({
      nodes: [...twoSteps().nodes, { id: "c", data: { title: "Ship" } }],
      edges: [
        { id: "e1", source: "a", target: "b" },
        { id: "e2", source: "b", target: "c" },
      ],
    });
    const remove = screen.getByRole("button", { name: "Delete selection" });
    expect(remove.hasAttribute("disabled")).toBe(true);
    editor.node("a").focus();
    await editor.user.keyboard("{Delete}");
    expect(editor.changes.length).toBe(0);

    editor.node("b").focus();
    await editor.user.keyboard("{Enter}{Delete}");
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "c"]);
    expect(editor.last()?.edges).toEqual([]);

    const field = document.createElement("input");
    editor.region.querySelector(".react-flow")?.append(field);
    editor.node("a").focus();
    await editor.user.keyboard("{Enter}");
    field.focus();
    await editor.user.keyboard("{Backspace}{Delete}{Control>}z{/Control}");
    expect(editor.changes.length).toBe(1);

    editor.node("a").focus();
    await editor.user.keyboard("{Backspace}");
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["c"]);
  });

  test("an outside change to the graph drops the undo and redo history instead of overwriting it", async () => {
    const editor = await openEditor(twoSteps());
    await editor.user.click(screen.getByRole("button", { name: "Agent task" }));
    await editor.replace({
      nodes: [
        { id: "a", data: { title: "Renamed outside" } },
        { id: "outside", data: { title: "Outside" } },
      ],
      edges: [],
    });
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
    editor.node("a").focus();
    await editor.user.keyboard("{Control>}z{/Control}");
    expect(editor.changes.length).toBe(1);
  });

  test("a connection whose start step is gone by release adds no edge", async () => {
    const editor = await openEditor(twoSteps());
    await editor.user.click(editor.handle("a", "source-right"));
    await editor.replace({ nodes: twoSteps().nodes.slice(1), edges: [] });
    await editor.user.click(editor.handle("b", "target-left"));
    expect(editor.changes).toEqual([]);
  });

  test("Enter on a focused edge selects it, so Delete removes the edge and not the step selected before", async () => {
    const editor = await openEditor({ ...twoSteps(), edges: [{ id: "e1", source: "a", target: "b" }] });
    editor.node("a").focus();
    await editor.user.keyboard("{Enter}");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const edge = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "g"));
    edge.setAttribute("class", "react-flow__edge");
    edge.setAttribute("data-id", "e1");
    edge.setAttribute("tabindex", "0");
    editor.region.querySelector(".react-flow")?.append(svg);
    edge.focus();
    await editor.user.keyboard("{Enter}{Delete}");
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(editor.last()?.edges).toEqual([]);
  });

  test("typing in an input inside a shadow root never deletes or undoes", async () => {
    const editor = await openEditor(twoSteps());
    editor.node("a").focus();
    await editor.user.keyboard("{Enter}");
    const host = document.createElement("div");
    editor.region.querySelector(".react-flow")?.append(host);
    const field = host.attachShadow({ mode: "open" }).appendChild(document.createElement("input"));
    // A browser retargets a shadow event to its host; only the composed path still names the input.
    host.addEventListener("keydown", (event) => {
      const path = [field, field.parentNode, ...event.composedPath()];
      Object.defineProperty(event, "composedPath", { value: () => path });
    });
    for (const key of ["Backspace", "Delete"]) {
      await act(async () => {
        host.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
      });
    }
    expect(editor.changes).toEqual([]);
  });

  test("an echo with reordered keys keeps the history, and a real outside change still clears it", async () => {
    const editor = await openEditor(twoSteps());
    await editor.user.click(screen.getByRole("button", { name: "Agent task" }));
    const added = editor.last() ?? { nodes: [], edges: [] };
    await editor.replace({
      nodes: added.nodes.map(({ position, data, id }) => ({ position, data, id })),
      edges: [],
    });
    await editor.user.click(screen.getByRole("button", { name: "Undo" }));
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "b"]);

    await editor.replace({ nodes: [{ id: "a", data: { title: "Renamed outside" } }], edges: [] });
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Redo" }).hasAttribute("disabled")).toBe(true);
  });

  describe("echo detection", () => {
    const undo = () => screen.getByRole("button", { name: "Undo" });
    const redo = () => screen.getByRole("button", { name: "Redo" });
    const disabled = () => [undo(), redo()].map((button) => button.hasAttribute("disabled"));
    const withData = (graph: Graph, data: GraphNodeInput["data"]): Graph => ({
      ...graph,
      nodes: graph.nodes.map((node) => (node.id === "a" ? { ...node, data } : node)),
    });
    const afterTwoAddsAndUndo = async (first: GraphNodeInput["data"], revision?: number) => {
      const editor = await openEditor({ nodes: [{ id: "a", data: first }], edges: [], revision });
      await editor.user.click(screen.getByRole("button", { name: "Wait" }));
      await editor.user.click(screen.getByRole("button", { name: "Wait" }));
      await editor.user.click(undo());
      expect(disabled()).toEqual([false, false]);
      return { editor, shown: editor.last() ?? { nodes: [], edges: [] } };
    };
    const expectClearedAndUndoInert = async (editor: Awaited<ReturnType<typeof openEditor>>) => {
      const count = editor.changes.length;
      expect(disabled()).toEqual([true, true]);
      editor.node("a").focus();
      await editor.user.keyboard("{Control>}z{/Control}");
      expect(editor.changes.length).toBe(count);
    };

    test("new node and edge objects that keep the same data reference keep the history", async () => {
      const editor = await openEditor({
        nodes: [
          { id: "a", data: { title: "Draft", due: new Date("2027-01-01") } },
          { id: "b", data: { title: "Review" } },
        ],
        edges: [{ id: "e1", source: "a", target: "b", label: "next" }],
      });
      await editor.user.click(screen.getByRole("button", { name: "Wait" }));
      await editor.user.click(screen.getByRole("button", { name: "Wait" }));
      await editor.user.click(undo());
      const shown = editor.last() ?? { nodes: [], edges: [] };
      await editor.replace({
        nodes: shown.nodes.map((node) => ({ ...node, position: node.position && { ...node.position } })),
        edges: shown.edges.map((edge) => ({ ...edge })),
      });
      expect(disabled()).toEqual([false, false]);
      await editor.user.click(undo());
      expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "b"]);
      expect(editor.last()?.edges).toEqual([{ id: "e1", source: "a", target: "b", label: "next" }]);
    });

    test("a sparse data array filled in from outside clears the history (S12)", async () => {
      // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
      const { editor, shown } = await afterTwoAddsAndUndo({ title: "Draft", stages: [, "Review"] });
      await editor.replace(withData(shown, { title: "Draft", stages: ["Draft", "Review"] }));
      await expectClearedAndUndoInert(editor);
    });

    test("a same-time Date subclass with another zone from outside clears the history (S13)", async () => {
      class ZonedDate extends Date {
        constructor(
          time: number,
          readonly zone: string,
        ) {
          super(time);
        }
      }
      const time = Date.parse("2027-01-01T00:00:00Z");
      const { editor, shown } = await afterTwoAddsAndUndo({
        title: "Draft",
        due: new ZonedDate(time, "UTC"),
      });
      await editor.replace(
        withData(shown, { title: "Draft", due: new ZonedDate(time, "America/Sao_Paulo") }),
      );
      await expectClearedAndUndoInert(editor);
    });

    test("a copied data object from outside clears the history, even with equal values", async () => {
      const { editor, shown } = await afterTwoAddsAndUndo({ title: "Draft" });
      await editor.replace(withData(shown, { title: "Draft" }));
      await expectClearedAndUndoInert(editor);
    });

    test("a new revision clears the history; an echo under the same revision keeps it", async () => {
      const { editor, shown } = await afterTwoAddsAndUndo({ title: "Draft" }, 1);
      await editor.replace({ ...shown, revision: 1 });
      expect(disabled()).toEqual([false, false]);
      await editor.replace({ ...shown, revision: 2 });
      await expectClearedAndUndoInert(editor);
    });
  });

  test("Ctrl+Z immediately after keyboard Delete restores a deleted node or edge (S15)", async () => {
    const editor = await openEditor({
      ...twoSteps(),
      edges: [{ id: "e1", source: "a", target: "b" }],
    });
    editor.node("a").focus();
    await editor.user.keyboard("{Enter}{Delete}");
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["b"]);
    expect(editor.changes.length).toBe(1);

    await editor.user.keyboard("{Control>}z{/Control}");
    expect(editor.changes.length).toBe(2);
    expect(editor.last()?.nodes.map((node) => node.id)).toEqual(["a", "b"]);
    expect(editor.last()?.edges).toEqual([{ id: "e1", source: "a", target: "b" }]);

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const edge = svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "g"));
    edge.setAttribute("class", "react-flow__edge");
    edge.setAttribute("data-id", "e1");
    edge.setAttribute("tabindex", "0");
    editor.region.querySelector(".react-flow")?.append(svg);
    edge.focus();
    await editor.user.keyboard("{Enter}{Delete}");
    expect(editor.last()?.edges).toEqual([]);
    expect(editor.changes.length).toBe(3);

    await editor.user.keyboard("{Control>}z{/Control}");
    expect(editor.changes.length).toBe(4);
    expect(editor.last()?.edges).toEqual([{ id: "e1", source: "a", target: "b" }]);
  });

  test("a drag or connection begun before an outside reload cannot mutate the replacement graph (S14)", async () => {
    const editor = await openEditor({ ...twoSteps(), revision: 1 });
    const mouse = (target: EventTarget, type: string, x: number, y: number) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: 1,
      });
      Object.defineProperty(event, "view", { value: window });
      act(() => {
        target.dispatchEvent(event);
      });
    };

    mouse(editor.node("b"), "mousedown", 10, 10);
    mouse(window, "mousemove", 20, 20);
    mouse(window, "mousemove", 80, 50);
    await editor.replace({
      nodes: [
        { id: "a", data: { title: "Reloaded A" }, position: { x: 40, y: 80 } },
        { id: "b", data: { title: "Reloaded B" }, position: { x: 510, y: 260 } },
      ],
      edges: [],
      revision: 2,
    });
    mouse(window, "mouseup", 80, 50);
    expect(editor.changes).toEqual([]);
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
    expect(editor.node("b").style.transform).toBe("translate(510px,260px)");

    // Pointer pressed before reload whose first movement crosses drag threshold AFTER reload.
    mouse(editor.node("b"), "mousedown", 10, 10);
    await editor.replace({
      nodes: [
        { id: "a", data: { title: "Reloaded A1" }, position: { x: 40, y: 80 } },
        { id: "b", data: { title: "Reloaded B1" }, position: { x: 420, y: 180 } },
      ],
      edges: [],
      revision: 3,
    });
    mouse(window, "mousemove", 20, 20);
    mouse(window, "mousemove", 90, 60);
    await act(async () => {});
    mouse(window, "mouseup", 90, 60);
    expect(editor.changes).toEqual([]);
    expect(editor.node("b").style.transform).toBe("translate(420px,180px)");

    await editor.user.click(editor.handle("a", "source-right"));
    await editor.replace({
      nodes: [
        { id: "a", data: { title: "Reloaded A2" }, position: { x: 40, y: 80 } },
        { id: "b", data: { title: "Reloaded B2" }, position: { x: 510, y: 260 } },
      ],
      edges: [],
      revision: 4,
    });
    await editor.user.click(editor.handle("b", "target-left"));
    expect(editor.changes).toEqual([]);

    // Fresh gesture on the replacement graph still works cleanly.
    await editor.user.click(editor.handle("a", "source-right"));
    await editor.user.click(editor.handle("b", "target-left"));
    expect(editor.changes.length).toBe(1);
    expect(editor.last()?.edges).toEqual([
      { id: "edge-1", source: "a", target: "b", sourceSide: "right", targetSide: "left" },
    ]);
  });

  test("BigInt node data renders read-only and editable without throwing", async () => {
    await act(async () =>
      render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <GraphCanvas
            ariaLabel="Saved canvas"
            layout="preserved"
            nodes={[{ id: "a", data: { title: "Left", count: 1n }, position: { x: 40, y: 60 } }]}
            edges={[]}
          />
        </LocaleProvider>,
      ),
    );
    const region = await screen.findByRole("region", { name: "Saved canvas" });
    expect(region.querySelector<HTMLElement>(".react-flow__node")?.style.transform).toBe(
      "translate(40px,60px)",
    );

    const editor = await openEditor({ nodes: [{ id: "a", data: { title: "Draft", count: 1n } }], edges: [] });
    await editor.user.click(screen.getByRole("button", { name: "Wait" }));
    await editor.user.click(screen.getByRole("button", { name: "Undo" }));
    expect(editor.last()?.nodes.map((node) => [node.id, node.data.count])).toEqual([["a", 1n]]);
  });
});
