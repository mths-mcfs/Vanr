import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Debate, Role } from "@vanr/contract";
import { newServer, renderApp } from "../../test/app.tsx";
import { countWaitingDebates, isDebateAwaitingHuman } from "./debates-badge.ts";

const WS = "workspace_birchwood";
const HOME = `/workspace/${WS}`;
const findRail = () => screen.findByRole("navigation", { name: "Areas" });

const makeDebate = (overrides: Partial<Debate> = {}): Debate => ({
  id: "deb_1",
  agentIds: ["agt_scout"],
  anonymous: true,
  awaitedUserId: null,
  channelId: null,
  createdAt: "2026-11-14T10:00:00.000Z",
  createdBy: { type: "person", id: "usr_jonas" },
  deadline: null,
  destinations: [],
  endReason: null,
  engagedAgentIds: [],
  format: "decision",
  goal: "Goal",
  leadAgentId: null,
  leadUserId: null,
  options: [],
  origin: null,
  peopleVotes: [],
  phase: "debating",
  pseudonyms: null,
  requesterUserId: "usr_jonas",
  roles: [],
  round: 0,
  roundLimit: 1,
  speakers: [],
  spendCapPercent: null,
  spendCapUsd: null,
  stallInfo: null,
  status: "open",
  style: "standard",
  title: "Question",
  updatedAt: "2026-11-14T10:00:00.000Z",
  userIds: [],
  verdictState: null,
  veto: null,
  waitingUserIds: [],
  ...overrides,
});

describe("isDebateAwaitingHuman", () => {
  test.each<{
    name: string;
    debate: Partial<Debate>;
    userId: string;
    role: Role;
    expected: boolean;
  }>([
    {
      name: "open debate waiting on the user",
      debate: { status: "open", waitingUserIds: ["usr_ana"] },
      userId: "usr_ana",
      role: "member",
      expected: true,
    },
    {
      name: "open debate waiting on someone else",
      debate: { status: "open", waitingUserIds: ["usr_jonas"] },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
    {
      name: "stalled debate is not counted",
      debate: { status: "stalled", waitingUserIds: ["usr_ana"], requesterUserId: "usr_ana" },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
    {
      name: "canceled debate is not counted",
      debate: { status: "canceled", requesterUserId: "usr_ana" },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
    {
      name: "done debate awaiting ratification counts for creator",
      debate: {
        status: "done",
        verdictState: null,
        veto: null,
        createdBy: { type: "person", id: "usr_iris" },
      },
      userId: "usr_iris",
      role: "member",
      expected: true,
    },
    {
      name: "done debate awaiting ratification counts for admin",
      debate: { status: "done", verdictState: null, veto: null },
      userId: "usr_ana",
      role: "admin",
      expected: true,
    },
    {
      name: "done debate awaiting ratification does not count for unrelated member",
      debate: { status: "done", verdictState: null, veto: null },
      userId: "usr_iris",
      role: "member",
      expected: false,
    },
    {
      name: "done debate with accepted verdict is not counted",
      debate: {
        status: "done",
        verdictState: { state: "accepted", acceptedAt: "2026-11-14T11:00:00.000Z", endorsedBy: "usr_ana" },
      },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
    {
      name: "done debate with reverted verdict is not counted",
      debate: {
        status: "done",
        verdictState: {
          state: "reverted",
          acceptedAt: "2026-11-14T11:00:00.000Z",
          endorsedBy: "usr_ana",
          revertedAt: "2026-11-14T12:00:00.000Z",
          revertedBy: "usr_ana",
        },
      },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
    {
      name: "done debate with veto is not counted",
      debate: {
        status: "done",
        verdictState: null,
        veto: { at: "2026-11-14T11:00:00.000Z", by: "usr_ana", reason: "No" },
      },
      userId: "usr_ana",
      role: "owner",
      expected: false,
    },
  ])("$name", ({ debate, userId, role, expected }) => {
    expect(isDebateAwaitingHuman(makeDebate(debate), userId, role)).toBe(expected);
  });

  test("counts both human-turn and awaiting-ratification debates", () => {
    const debates = [
      makeDebate({ id: "deb_turn", status: "open", waitingUserIds: ["usr_ana"] }),
      makeDebate({ id: "deb_ratify", status: "done", verdictState: null, veto: null }),
      makeDebate({
        id: "deb_done",
        status: "done",
        verdictState: { state: "accepted", acceptedAt: "2026-11-14T11:00:00.000Z", endorsedBy: "usr_ana" },
      }),
    ];
    expect(countWaitingDebates(debates, "usr_ana", "owner")).toBe(2);
    expect(countWaitingDebates(debates, "usr_iris", "member")).toBe(0);
  });
});

describe("Debates rail badge", () => {
  test("shows accessible count on the rail, updates on debate.turn_requested and debate.updated, and hides on error", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${HOME}/wiki`, signedInAs: "usr_ana", server });

    const nav = await findRail();
    const initial = await within(nav).findByRole("link", { name: "Debates, 1 waiting" });
    expect(initial.textContent).toBe("1");

    const ink = server.debates.debates.find((each) => each.id === "deb_ink");
    if (ink === undefined) throw new Error("missing deb_ink");
    ink.waitingUserIds = ["usr_ana"];
    ink.phase = "human_turn";
    await act(async () => {
      server.emit(WS, { type: "debate.turn_requested", debateId: "deb_ink", title: ink.title });
    });
    const afterTurn = await within(nav).findByRole("link", { name: "Debates, 2 waiting" });
    expect(afterTurn.textContent).toBe("2");

    ink.waitingUserIds = [];
    ink.status = "done";
    ink.phase = null;
    ink.verdictState = null;
    await act(async () => {
      server.emit(WS, { type: "debate.updated", debateId: "deb_ink" });
    });
    await waitFor(() =>
      expect(within(nav).getByRole("link", { name: "Debates, 2 waiting" }).textContent).toBe("2"),
    );

    ink.verdictState = {
      state: "accepted",
      acceptedAt: "2026-11-14T12:00:00.000Z",
      endorsedBy: "usr_ana",
    };
    await act(async () => {
      server.emit(WS, { type: "debate.updated", debateId: "deb_ink" });
    });
    await within(nav).findByRole("link", { name: "Debates, 1 waiting" });

    server.force("listDebates", { kind: "error", status: 200, code: "malformed" });
    await act(async () => {
      server.emit(WS, { type: "debate.updated", debateId: "deb_paper" });
    });
    await within(nav).findByRole("link", { name: "Debates" });

    server.unforce("listDebates");
    await act(async () => {
      server.emit(WS, { type: "debate.updated", debateId: "deb_paper" });
    });
    await within(nav).findByRole("link", { name: "Debates, 1 waiting" });
    app.unmount();
  });

  test("omits the badge when no debate waits on the member", async () => {
    await renderApp({ path: `${HOME}/wiki`, signedInAs: "usr_iris" });
    const nav = await findRail();
    const link = await within(nav).findByRole("link", { name: "Debates" });
    expect(link.textContent).toBe("");
  });
});
