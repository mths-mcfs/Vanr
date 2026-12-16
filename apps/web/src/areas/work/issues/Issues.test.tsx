import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createClient } from "@vanr/client";
import { newServer, renderApp } from "../../../../test/app.tsx";

const ISSUES = "/workspace/workspace_birchwood/issues";
const BOARD = `${ISSUES}?view=board`;

/** The options a select offers, opened from the keyboard. */
async function optionsOf(combobox: HTMLElement): Promise<string[]> {
  await act(async () => {
    combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  return (await screen.findAllByRole("option")).map((option) => option.textContent ?? "");
}

const lane = (name: RegExp) => screen.getByRole("region", { name });
const cardTitles = (region: HTMLElement) =>
  within(region)
    .queryAllByRole("listitem")
    .map((item) => within(item).getByRole("link").textContent);
/** A group of the list, by its stage's label. */
const group = (name: string) => screen.getByRole("list", { name });
/** The numbers of the issues a group lists, in order: each row reads "#<number> <title>" first. */
const rowNumbers = (list: HTMLElement) =>
  within(list)
    .queryAllByRole("link")
    .map((link) => Number(/^#(\d+) /.exec(link.textContent ?? "")?.[1]));

describe("the list", () => {
  test("groups by stage, what moves first; the done ones fold away until asked for", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "In progress" });
    expect(screen.queryByRole("region", { name: /^To do/ }) === null).toBe(true);
    expect(rowNumbers(group("In progress"))).toEqual([2]);
    // Who it is with is the detail; the agent at work says so.
    expect(within(group("In progress")).getByText("Ana Beatriz Souza · Scout at work")).toBeDefined();
    const reprint = within(group("To do")).getByRole("link", { name: /^#1 Reprint the spring catalogue/ });
    expect(within(reprint).getByText("Jonas Lind")).toBeDefined();
    // A due date wins over the priority as the quiet value.
    expect(within(reprint).getByText("Due Nov 11")).toBeDefined();
    expect(rowNumbers(group("Done"))).toEqual([]);
    await app.user.click(within(group("Done")).getByRole("button", { name: "Show 1 issue" }));
    const archive = within(group("Done")).getByRole("link", { name: /^#3 Archive the old invoices/ });
    expect(within(archive).getByText("Low")).toBeDefined();
    await app.user.click(within(group("Done")).getByRole("button", { name: "Hide them" }));
    expect(rowNumbers(group("Done"))).toEqual([]);
  });

  test("who it's with narrows the rows from the one menu; a search that finds nothing says so", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_jonas" });
    await screen.findByRole("list", { name: "In progress" });
    await app.user.click(screen.getByRole("button", { name: "All issues" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "With the agent" }));
    expect(rowNumbers(group("In progress"))).toEqual([2]);
    expect(screen.queryByRole("list", { name: "To do" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "All issues · With the agent" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Mine" }));
    expect(rowNumbers(group("To do"))).toEqual([1]);
    expect(screen.queryByRole("list", { name: "In progress" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "All issues · Mine" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Everyone" }));
    await app.user.type(screen.getByRole("searchbox", { name: "Search issues" }), "pelican");
    await app.advance(300);
    expect(await screen.findByText("Nothing matches")).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "listIssues" && call.params.q === "pelican")).toBe(
      true,
    );
  });

  test("list and board are two views of the same issues, kept in the address", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "In progress" });
    // The other view is one item of the "more" menu, named after the view it opens.
    const viewAs = async (item: string) => {
      await app.user.click(screen.getByRole("button", { name: "More" }));
      await app.user.click(await screen.findByRole("menuitem", { name: item }));
    };
    await viewAs("View as board");
    expect(cardTitles(await screen.findByRole("region", { name: /^To do/ }))).toEqual([
      "Reprint the spring catalogue",
    ]);
    expect(app.address()).toBe(`${ISSUES}?view=board`);
    await viewAs("View as list");
    expect(await screen.findByRole("list", { name: "To do" })).toBeDefined();
    expect(app.address()).toBe(ISSUES);
  });
});

describe("the board", () => {
  test("a column per open stage with its cards; the canceled column only on request", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    await screen.findByRole("region", { name: /^To do/ });
    expect(cardTitles(lane(/^To do/))).toEqual(["Reprint the spring catalogue"]);
    expect(cardTitles(lane(/^In progress/))).toEqual(["Draft the release notes"]);
    expect(within(lane(/^In review/)).getByText("Nothing here")).toBeDefined();
    expect(cardTitles(lane(/^Done/))).toEqual(["Archive the old invoices"]);
    expect(screen.queryByRole("region", { name: /^Canceled/ }) === null).toBe(true);
    const card = within(lane(/^To do/)).getByRole("listitem");
    expect(within(card).getByRole("img", { name: "1 of 2 criteria met" })).toBeDefined();
    expect(within(card).getByRole("img", { name: "Priority: High" })).toBeDefined();
    expect(within(card).getByText("Jonas Lind")).toBeDefined();
    // Delegated to Scout: the card names the agent and its session's state.
    expect(within(lane(/^In progress/)).getByText("Scout")).toBeDefined();
    expect(within(lane(/^In progress/)).getByText("Working")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "All issues" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Show canceled" }));
    expect(screen.getByRole("region", { name: /^Canceled/ })).toBeDefined();
  });

  test("Space picks a card up, the arrows carry it, Space drops it, and the server keeps it there", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    const grab = await screen.findByRole("button", { name: "Move #1" });
    await act(async () => grab.focus());
    // Focusing the grip selects the card; the selection doesn't take the focus from the grip.
    expect(document.activeElement === grab).toBe(true);
    fireEvent.keyDown(grab, { key: " " });
    expect(screen.getByRole("status").textContent).toBe("#1 picked up in To do, position 1 of 1.");
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    expect(screen.getByRole("status").textContent).toBe("#1 is over In progress, position 1 of 2.");
    // Drawn where it would land, before the card already there; and still the focused control.
    expect(cardTitles(lane(/^In progress/))).toEqual([
      "Reprint the spring catalogue",
      "Draft the release notes",
    ]);
    await waitFor(() =>
      expect(document.activeElement === screen.getByRole("button", { name: "Move #1" })).toBe(true),
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });
    expect(screen.getByRole("status").textContent).toBe("#1 dropped in In progress, position 2 of 2.");
    await waitFor(() => {
      const moved = app.server.work.issues.find((issue) => issue.number === 1);
      const other = app.server.work.issues.find((issue) => issue.number === 2);
      expect(moved?.columnId).toBe("col_workspace_birchwood_in_progress");
      expect((moved?.boardPosition ?? 0) > (other?.boardPosition ?? 0)).toBe(true);
    });
    expect(cardTitles(lane(/^In progress/))).toEqual([
      "Draft the release notes",
      "Reprint the spring catalogue",
    ]);
  });

  test("Escape puts a carried card back without asking the server", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    const grab = await screen.findByRole("button", { name: "Move #1" });
    fireEvent.keyDown(grab, { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "Escape" });
    expect(screen.getByRole("status").textContent).toBe("#1 went back to To do.");
    expect(cardTitles(lane(/^To do/))).toEqual(["Reprint the spring catalogue"]);
    expect(app.server.calls.some((call) => call.method === "updateIssue")).toBe(false);
  });

  test("a move the server refuses goes back, and a toast says why", async () => {
    const server = newServer();
    server.force("updateIssue", { kind: "error", status: 503, code: "unavailable" }, 4);
    await renderApp({ path: BOARD, signedInAs: "usr_ana", server });
    fireEvent.keyDown(await screen.findByRole("button", { name: "Move #1" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: " " });
    expect(await screen.findByText("#1 could not be moved, so it went back")).toBeDefined();
    await waitFor(() => expect(cardTitles(lane(/^To do/))).toEqual(["Reprint the spring catalogue"]));
  });
});

describe("the issues' other states", () => {
  test("no issues yet: what an issue is and how to write one", async () => {
    const server = newServer();
    server.work.issues = [];
    await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No issues yet")).toBeDefined();
    // One way to add one: the screen's primary action, and nothing to narrow or switch yet.
    expect(screen.getAllByRole("button", { name: "New issue" })).toHaveLength(1);
    expect(screen.queryByRole("searchbox", { name: "Search issues" }) === null).toBe(true);
  });

  test("a list that did not load says so and loads again on retry", async () => {
    const server = newServer();
    server.force("listIssues", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The issues could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "To do" })).toBeDefined();
  });
});

describe("a new issue", () => {
  test("human creation keeps Markdown list lines in the description without creating AI criteria, and lands on top of its column", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New issue" });
    // The title's count shows only near its limit.
    expect(within(dialog).queryByText(/of 300 characters/) === null).toBe(true);
    await app.user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Fix the guillotine");
    await app.user.click(within(dialog).getByRole("textbox", { name: "Description" }));
    await app.user.paste("The blade drifts.\n- Blade aligned\n- [ ] Test cut done");
    expect(within(dialog).queryByText(/acceptance criteria/) === null).toBe(true);
    await app.user.click(within(dialog).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByText("#4 created")).toBeDefined();
    const created = app.server.work.issues.find((issue) => issue.number === 4);
    expect([created?.description, created?.criteria, created?.priority]).toEqual([
      "The blade drifts.\n- Blade aligned\n- [ ] Test cut done",
      [],
      "none",
    ]);
    await waitFor(() => expect(rowNumbers(group("To do"))).toEqual([4, 1]));
  });

  test("its settings are one group: a person as the assignee, the agent as one switch, no finished column", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New issue" });
    // No agent to pick among: the Principal Agent takes it, or nobody does.
    expect(within(dialog).queryByRole("combobox", { name: "Delegate to an agent" }) === null).toBe(true);
    expect(await optionsOf(within(dialog).getByRole("combobox", { name: "Assignee" }))).toEqual([
      "Unassigned",
      "Ana Beatriz Souza (@ana)",
      "Íris Valença (@iris)",
      "Jonas Lind (@jonas)",
      "Tomás Eriksen (@tomas)",
    ]);
    await app.user.keyboard("{Escape}");
    expect(await optionsOf(within(dialog).getByRole("combobox", { name: "Column" }))).toEqual([
      "To do",
      "In progress",
      "In review",
    ]);
    await app.user.keyboard("{Escape}");
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(true);
    await app.user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Oil the press");
    expect(within(dialog).queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true);
    await app.user.click(within(dialog).getByRole("switch", { name: "Hand it to Scout" }));
    expect(within(dialog).getByRole("group", { name: "Delegation limit" })).toBeDefined();
    await app.user.type(within(dialog).getByRole("textbox", { name: "Cap per session (US$)" }), "7.5");
    await app.user.click(within(dialog).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByText("#4 created")).toBeDefined();
    const created = app.server.work.issues.find((issue) => issue.number === 4);
    expect(created?.delegate).toEqual({
      type: "agent",
      id: "agt_scout",
    });
    expect(created?.sessionCapUsd).toBe(7.5);
  });

  test("new issue hides session cap from a member even when handing to the agent", async () => {
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_iris" });
    await app.user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New issue" });
    await app.user.click(within(dialog).getByRole("switch", { name: "Hand it to Scout" }));
    expect(within(dialog).getByRole("group", { name: "Delegation limit" })).toBeDefined();
    expect(within(dialog).queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true);
  });

  test("new issue clears invalid or prior session cap when hidden by agent reachability or toggle", async () => {
    const server = newServer();
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New issue" });
    await app.user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Calibrate cutter");
    await app.user.click(within(dialog).getByRole("switch", { name: "Hand it to Scout" }));

    // 1. Typing an invalid cap ("0") disables Create issue; toggling delegation off & on resets clean.
    const cap1 = within(dialog).getByRole("textbox", { name: "Cap per session (US$)" }) as HTMLInputElement;
    await app.user.type(cap1, "0");
    expect(within(dialog).getByRole("alert")).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(within(dialog).getByRole("switch", { name: "Hand it to Scout" }));
    expect(within(dialog).queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(false);
    await app.user.click(within(dialog).getByRole("switch", { name: "Hand it to Scout" }));
    const cap2 = within(dialog).getByRole("textbox", { name: "Cap per session (US$)" }) as HTMLInputElement;
    expect(cap2.value).toBe("");
    expect(within(dialog).queryByRole("alert") === null).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(false);

    // 2. Typing "0" then principal disappears (reachable=false) and returns (reachable=true):
    // field remounts empty, no error, button is enabled, and submit omits sessionCapUsd.
    await app.user.type(cap2, "0");
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(true);
    const isAgentsQuery = (query: { queryKey: readonly unknown[] }) => query.queryKey[2] === "listAgents";
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.reachable = false;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ predicate: isAgentsQuery });
    });
    await waitFor(() =>
      expect(within(dialog).queryByRole("textbox", { name: "Cap per session (US$)" }) === null).toBe(true),
    );
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(false);

    if (scout !== undefined) scout.reachable = true;
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries({ predicate: isAgentsQuery });
    });
    const cap3 = (await within(dialog).findByRole("textbox", {
      name: "Cap per session (US$)",
    })) as HTMLInputElement;
    expect(cap3.value).toBe("");
    expect(within(dialog).queryByRole("alert") === null).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Create issue" }).hasAttribute("disabled")).toBe(false);

    await app.user.click(within(dialog).getByRole("button", { name: "Create issue" }));
    expect(await screen.findByText("#4 created")).toBeDefined();
    const createCall = server.calls.find((call) => call.method === "createIssue");
    expect(createCall?.params.sessionCapUsd).toBeUndefined();
    expect(server.work.issues.find((issue) => issue.number === 4)?.sessionCapUsd).toBeNull();
  });

  test("the agent is not offered to someone who may not set it to work", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.reachable = false;
    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = await screen.findByRole("dialog", { name: "New issue" });
    expect(within(dialog).getByRole("combobox", { name: "Priority" })).toBeDefined();
    expect(within(dialog).queryByRole("switch") === null).toBe(true);
  });
});

describe("moving cards", () => {
  test("a card dragged with the mouse lands in the column it is dropped on", async () => {
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    const card = within(await screen.findByRole("region", { name: /^To do/ })).getByRole("listitem");
    // The browser's drag data, as far as the board uses it.
    let data = "";
    const dataTransfer = {
      setData: (_type: string, value: string) => {
        data = value;
      },
      getData: () => data,
      set effectAllowed(_value: string) {},
    };
    fireEvent.dragStart(card, { dataTransfer });
    const target = lane(/^In review/);
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    expect(cardTitles(lane(/^In review/))).toEqual(["Reprint the spring catalogue"]);
    await waitFor(() =>
      expect(app.server.work.issues.find((issue) => issue.number === 1)?.columnId).toBe(
        "col_workspace_birchwood_reviewing",
      ),
    );
  });

  test("two moves on their way at once: the refused one goes back with its toast, the other one stays", async () => {
    const server = newServer();
    const first = server.work.issues.find((issue) => issue.number === 1)?.id;
    server.force(
      "updateIssue",
      { kind: "error", status: 503, code: "unavailable" },
      1,
      (params) => params.issueId === first,
    );
    const held = server.hold("updateIssue");
    const app = await renderApp({ path: BOARD, signedInAs: "usr_ana", server });
    for (const [number, way] of [
      [1, "ArrowRight"],
      [3, "ArrowLeft"],
    ] as const) {
      fireEvent.keyDown(await screen.findByRole("button", { name: `Move #${number}` }), { key: " " });
      fireEvent.keyDown(screen.getByRole("button", { name: `Move #${number}` }), { key: way });
      fireEvent.keyDown(screen.getByRole("button", { name: `Move #${number}` }), { key: " " });
    }
    await act(async () => held.release());
    expect(await screen.findByText("#1 could not be moved, so it went back")).toBeDefined();
    await waitFor(() => expect(cardTitles(lane(/^To do/))).toEqual(["Reprint the spring catalogue"]));
    await waitFor(() => expect(cardTitles(lane(/^In review/))).toEqual(["Archive the old invoices"]));
    expect(app.server.work.issues.find((issue) => issue.number === 3)?.columnId).toBe(
      "col_workspace_birchwood_reviewing",
    );
  });

  test("a card put back with Escape keeps the focus on its move button", async () => {
    await renderApp({ path: BOARD, signedInAs: "usr_ana" });
    fireEvent.keyDown(await screen.findByRole("button", { name: "Move #1" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("button", { name: "Move #1" }), { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement === screen.getByRole("button", { name: "Move #1" })).toBe(true),
    );
    expect(cardTitles(lane(/^To do/))).toEqual(["Reprint the spring catalogue"]);
  });
});

describe("web fake projects parity (S7-S10, D5/D6)", () => {
  test("filters private realtime events by audience, validates sectors/D4 and preserves status/moveTo order", async () => {
    const server = newServer();
    const workspaceId = "workspace_birchwood";
    const asUser = (userId: string) => {
      const jar = { session: server.sessionFor(userId) };
      return {
        jar,
        api: createClient({ baseUrl: "http://vanr.test", fetch: server.fetch(jar) }).api,
      };
    };
    const ana = asUser("usr_ana");
    const iris = asUser("usr_iris");
    const tomas = asUser("usr_tomas");

    // S9: seeded public project is linked to sec_print; unknown sector returns 404
    const initial = await ana.api.listProjects({ workspaceId });
    expect(initial.map((p) => [p.visibility, p.sectorId])).toEqual([
      ["workspace", "sec_print"],
      ["private", null],
    ]);
    await expect(
      ana.api.createProject({ workspaceId, body: { name: "Bad", sectorId: "sector_missing" } }),
    ).rejects.toMatchObject({ status: 404 });

    // S7: audience-filtered realtime on private project create / invite / remove
    const received: Record<string, string[]> = { usr_ana: [], usr_iris: [], usr_tomas: [] };
    for (const [uid, actor] of [
      ["usr_ana", ana],
      ["usr_iris", iris],
      ["usr_tomas", tomas],
    ] as const) {
      const sock = server.socketFactory(actor.jar)(
        `ws://vanr.test/api/v1/realtime?workspaceId=${workspaceId}`,
      );
      sock.onmessage = (ev) => {
        const frame = JSON.parse(String(ev.data)) as { type?: string; event?: { type?: string } };
        if (frame.type === "event" && frame.event?.type?.startsWith("project.")) {
          received[uid]?.push(frame.event.type);
        }
      };
    }
    await Promise.resolve();

    const priv = await ana.api.createProject({
      workspaceId,
      body: { name: "Secret", visibility: "private" },
    });
    expect(received).toEqual({ usr_ana: ["project.updated"], usr_iris: [], usr_tomas: [] });

    await ana.api.addProjectMember({ workspaceId, projectId: priv.id, body: { userId: "usr_iris" } });
    received.usr_ana = [];
    received.usr_iris = [];
    received.usr_tomas = [];
    await ana.api.removeProjectMember({ workspaceId, projectId: priv.id, userId: "usr_iris" });
    expect(received).toEqual({
      usr_ana: ["project.updated"],
      usr_iris: ["project.deleted"],
      usr_tomas: [],
    });

    // S10: D4 rejects agentId on private status (403) and persists it on workspace status
    const firstPrivStatus = priv.statuses?.[0];
    if (!firstPrivStatus) throw new Error("Expected statuses");
    await expect(
      ana.api.updateProjectStatus({
        workspaceId,
        projectId: priv.id,
        statusId: firstPrivStatus.id,
        body: { agentId: "agt_scout" },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const wsAfterAgent = await ana.api.updateProjectStatus({
      workspaceId,
      projectId: "prj_catalogue",
      statusId: "col_prj_catalogue_todo",
      body: { agentId: "agt_scout" },
    });
    expect(wsAfterAgent.find((s) => s.id === "col_prj_catalogue_todo")?.agentId).toBe("agt_scout");

    // S12: archived agent returns 404 and out-of-audience agent returns 403, preserving previous agentId
    const archivedAgent = server.agents.find((a) => a.id === "agt_tally");
    const restrictedAgent = server.agents.find((a) => a.id === "agt_ledger");
    if (!archivedAgent || !restrictedAgent) throw new Error("Expected seeded agents");
    archivedAgent.archivedAt = "2026-11-03T00:00:00.000Z";
    restrictedAgent.ownerUserId = "usr_jonas";
    restrictedAgent.audience = { mode: "people", userIds: ["usr_jonas"] };

    await expect(
      ana.api.updateProjectStatus({
        workspaceId,
        projectId: "prj_catalogue",
        statusId: "col_prj_catalogue_todo",
        body: { agentId: archivedAgent.id },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    const afterArchived = await ana.api.listProjectStatuses({ workspaceId, projectId: "prj_catalogue" });
    expect(afterArchived.find((s) => s.id === "col_prj_catalogue_todo")?.agentId).toBe("agt_scout");

    await expect(
      ana.api.updateProjectStatus({
        workspaceId,
        projectId: "prj_catalogue",
        statusId: "col_prj_catalogue_todo",
        body: { agentId: restrictedAgent.id },
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const afterOutOfAudience = await ana.api.listProjectStatuses({ workspaceId, projectId: "prj_catalogue" });
    expect(afterOutOfAudience.find((s) => s.id === "col_prj_catalogue_todo")?.agentId).toBe("agt_scout");

    // S8: moving status right within stage, moving to done without index, and moveTo task order
    const withSecond = await ana.api.createProjectStatus({
      workspaceId,
      projectId: priv.id,
      body: { name: "Second", stage: "todo" },
    });
    const second = withSecond.find((s) => s.name === "Second");
    if (!second) throw new Error("Expected Second status");
    const swapped = await ana.api.updateProjectStatus({
      workspaceId,
      projectId: priv.id,
      statusId: firstPrivStatus.id,
      body: { index: 1 },
    });
    expect(swapped.filter((s) => s.stage === "todo").map((s) => s.name)).toEqual(["Second", "To do"]);
    const toDone = await ana.api.updateProjectStatus({
      workspaceId,
      projectId: priv.id,
      statusId: second.id,
      body: { stage: "done" },
    });
    expect(toDone.filter((s) => s.stage === "done").map((s) => s.name)).toEqual(["Done", "Second"]);

    // Seed 3 tasks in `second` with positions [4, 1, 1] and ascending numbers -> moveTo orders [3rd, 2nd, 1st]
    const baseIssue = server.work.issues[0];
    if (!baseIssue) throw new Error("Expected base issue");
    for (const [n, pos] of [
      [101, 4],
      [102, 1],
      [103, 1],
    ] as const) {
      server.work.issues.push({
        ...baseIssue,
        id: `iss_order_${n}`,
        number: n,
        title: `Task ${n}`,
        projectId: priv.id,
        columnId: second.id,
        boardPosition: pos,
      });
    }
    await ana.api.deleteProjectStatus({
      workspaceId,
      projectId: priv.id,
      statusId: second.id,
      query: { moveTo: firstPrivStatus.id },
    });
    const movedNumbers = server.work.issues
      .filter((i) => i.projectId === priv.id && i.columnId === firstPrivStatus.id)
      .sort((a, b) => a.boardPosition - b.boardPosition)
      .map((i) => i.number);
    expect(movedNumbers).toEqual([103, 102, 101]);
  });

  test("enforces pre-dedupe comment caps, 100-link cap with duplicate 200, and linked base_row dual-ACL (S6/S7)", async () => {
    const server = newServer();
    const workspaceId = "workspace_birchwood";
    const asUser = (userId: string) => {
      const jar = { session: server.sessionFor(userId) };
      const fetch = server.fetch(jar);
      return {
        jar,
        fetch,
        api: createClient({ baseUrl: "http://vanr.test", fetch }).api,
      };
    };
    const ana = asUser("usr_ana");
    const iris = asUser("usr_iris");

    const task = await ana.api.createIssue({
      workspaceId,
      body: { title: "S6/S7 web fake test", projectId: "prj_catalogue" },
    });
    const publicPage = server.wiki.pages.find((p) => p.workspaceId === workspaceId && p.deletedAt === null);
    if (!publicPage) throw new Error("Expected seeded wiki page");
    const publicPageId = publicPage.id ?? `pg_${publicPage.slug}`;

    // S6: pre-dedupe limits on attachedFileIds (>10) and pageRefs (>20) even with duplicate entries
    await expect(
      ana.api.createIssueComment({
        workspaceId,
        issueId: task.id,
        body: { text: "Too many files", attachedFileIds: Array.from({ length: 11 }, () => "fil_plan") },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(
      ana.api.createIssueComment({
        workspaceId,
        issueId: task.id,
        body: {
          text: "Too many pageRefs",
          pageRefs: Array.from({ length: 21 }, () => ({ pageId: publicPageId, title: publicPage.title })),
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

    // S7: create a source Base, add a row, then create a linked Base via linkedTableId
    const srcBase = await ana.api.createBase({ workspaceId, body: { title: "Source Tracker" } });
    const srcTable = srcBase.tables[0];
    if (!srcTable) throw new Error("Expected source table");
    const srcRow = await ana.api.createBaseTableRow({
      workspaceId,
      baseId: srcBase.id,
      tableId: srcTable.id,
      body: { props: { [srcTable.titlePropId]: "Launch Item" } },
    });

    const linkedBase = await ana.api.createBase({
      workspaceId,
      body: { title: "Linked Launch View", linkedTableId: srcTable.id },
    });
    expect(linkedBase.kind).toBe("linked");
    expect(linkedBase.tableId).toBeNull();
    expect(linkedBase.tables[0]?.id).toBe(srcTable.id);
    const listedLinked = (await ana.api.listBases({ workspaceId })).find((b) => b.id === linkedBase.id);
    expect(listedLinked?.kind).toBe("linked");
    expect(listedLinked?.tableId).toBeNull();

    // Link source row through the linked base view -> resolves title from source table and succeeds!
    const linkedRowLink = await ana.api.createIssueLink({
      workspaceId,
      issueId: task.id,
      body: {
        targetKind: "base_row",
        targetId: srcRow.id,
        targetMeta: { databaseId: linkedBase.id },
      },
    });
    expect(linkedRowLink.label).toBe("Launch Item");
    expect(linkedRowLink.targetMeta).toEqual({ databaseId: linkedBase.id, tableId: srcTable.id });

    // Both Ana and Iris see the linked row while both bases are workspace-readable.
    expect((await iris.api.listIssueLinks({ workspaceId, issueId: task.id })).map((l) => l.id)).toEqual([
      linkedRowLink.id,
    ]);

    // Seed a private wiki page readable only by Ana to test dual-base ACL.
    server.wiki.pages.push({
      ...publicPage,
      id: "kp_ana_only",
      slug: "ana-only",
      title: "Ana Only",
      deletedAt: null,
      access: { kind: "private", userIds: ["usr_ana"], agentIds: [] },
    });

    // Restrict the LINKED base -> Iris sees 0 links while Ana still sees it.
    const fakeLinked = server.bases.bases.find((b) => b.id === linkedBase.id);
    const fakeSource = server.bases.bases.find((b) => b.id === srcBase.id);
    if (!fakeLinked || !fakeSource) throw new Error("Expected fake bases");
    fakeLinked.pageId = "kp_ana_only";
    expect(await iris.api.listIssueLinks({ workspaceId, issueId: task.id })).toEqual([]);
    expect((await ana.api.listIssueLinks({ workspaceId, issueId: task.id })).map((l) => l.id)).toEqual([
      linkedRowLink.id,
    ]);

    // Open linked base again, restrict the SOURCE base -> Iris sees 0 links and cannot link via linkedBase!
    fakeLinked.pageId = null;
    fakeSource.pageId = "kp_ana_only";
    expect(await iris.api.listIssueLinks({ workspaceId, issueId: task.id })).toEqual([]);
    await expect(
      iris.api.createIssueLink({
        workspaceId,
        issueId: task.id,
        body: {
          targetKind: "base_row",
          targetId: srcRow.id,
          targetMeta: { databaseId: linkedBase.id },
        },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    fakeSource.pageId = null;

    // S6: 100-link cap (1 existing linkedRowLink + 99 URLs = 100)
    for (let i = 0; i < 99; i++) {
      await ana.api.createIssueLink({
        workspaceId,
        issueId: task.id,
        body: { targetKind: "url", url: `https://vanr.dev/web/${i}` },
      });
    }
    const dupRes = await ana.fetch(
      `http://vanr.test/api/v1/workspaces/${workspaceId}/issues/${task.id}/links`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "url", url: "https://vanr.dev/web/0" }),
      },
    );
    expect(dupRes.status).toBe(200);
    await expect(
      ana.api.createIssueLink({
        workspaceId,
        issueId: task.id,
        body: { targetKind: "url", url: "https://vanr.dev/web/over" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "issue.too_many_links" });

    // Deleting the source base permanently prunes the dead base_row link so a new URL succeeds with 201.
    await ana.api.deleteBase({ workspaceId, baseId: srcBase.id });
    const afterDeleteRes = await ana.fetch(
      `http://vanr.test/api/v1/workspaces/${workspaceId}/issues/${task.id}/links`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "url", url: "https://vanr.dev/web/after-prune" }),
      },
    );
    expect(afterDeleteRes.status).toBe(201);
  });

  test("cascades source base deletion to bare linked bases (S6) and resolves multi-source linked views dynamically (S7)", async () => {
    const server = newServer();
    const workspaceId = "workspace_birchwood";
    const jar = { session: server.sessionFor("usr_ana") };
    const fetch = server.fetch(jar);
    const { api } = createClient({ baseUrl: "http://vanr.test", fetch });

    // S6: Deleting source A cascade-deletes a bare linked base L (404) and frees both base & base_row link slots.
    const srcOnly = await api.createBase({ workspaceId, body: { title: "Sole Source" } });
    const srcOnlyTable = srcOnly.tables[0];
    if (!srcOnlyTable) throw new Error("Expected table");
    const srcOnlyRow = await api.createBaseTableRow({
      workspaceId,
      baseId: srcOnly.id,
      tableId: srcOnlyTable.id,
      body: { props: { [srcOnlyTable.titlePropId]: "Sole Row" } },
    });
    const bareLinked = await api.createBase({
      workspaceId,
      body: { title: "Bare Linked", linkedTableId: srcOnlyTable.id },
    });

    const taskS6 = await api.createIssue({
      workspaceId,
      body: { title: "S6 cascade task", projectId: "prj_catalogue" },
    });
    await api.createIssueLink({
      workspaceId,
      issueId: taskS6.id,
      body: { targetKind: "base", targetId: bareLinked.id },
    });
    await api.createIssueLink({
      workspaceId,
      issueId: taskS6.id,
      body: { targetKind: "base_row", targetId: srcOnlyRow.id, targetMeta: { databaseId: bareLinked.id } },
    });
    for (let i = 0; i < 98; i++) {
      await api.createIssueLink({
        workspaceId,
        issueId: taskS6.id,
        body: { targetKind: "url", url: `https://vanr.dev/s6/${i}` },
      });
    }
    await expect(
      api.createIssueLink({
        workspaceId,
        issueId: taskS6.id,
        body: { targetKind: "url", url: "https://vanr.dev/s6/over" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "issue.too_many_links" });

    await api.deleteBase({ workspaceId, baseId: srcOnly.id });

    // bareLinked had no views left -> cascade-deleted (404 on getBase and absent from listBases).
    await expect(api.getBase({ workspaceId, baseId: bareLinked.id })).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect((await api.listBases({ workspaceId })).some((b) => b.id === bareLinked.id)).toBe(false);
    expect(await api.listIssueLinks({ workspaceId, issueId: taskS6.id })).toHaveLength(98);

    // Both dead links (base link to bareLinked + base_row link via bareLinked) are pruned -> 2 new URLs succeed, 3rd hits 409.
    for (const suffix of ["slot1", "slot2"]) {
      const res = await fetch(`http://vanr.test/api/v1/workspaces/${workspaceId}/issues/${taskS6.id}/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "url", url: `https://vanr.dev/s6/${suffix}` }),
      });
      expect(res.status).toBe(201);
    }
    await expect(
      api.createIssueLink({
        workspaceId,
        issueId: taskS6.id,
        body: { targetKind: "url", url: "https://vanr.dev/s6/slot3" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "issue.too_many_links" });

    // S7: Multi-source linked base L with views of both A and B, then remove view of A.
    const baseA = await api.createBase({ workspaceId, body: { title: "Source A" } });
    const baseB = await api.createBase({ workspaceId, body: { title: "Source B" } });
    const tableA = baseA.tables[0];
    const tableB = baseB.tables[0];
    if (!tableA || !tableB) throw new Error("Expected tables A and B");
    const rowA = await api.createBaseTableRow({
      workspaceId,
      baseId: baseA.id,
      tableId: tableA.id,
      body: { props: { [tableA.titlePropId]: "Alpha Row" } },
    });
    const rowB = await api.createBaseTableRow({
      workspaceId,
      baseId: baseB.id,
      tableId: tableB.id,
      body: { props: { [tableB.titlePropId]: "Beta Row" } },
    });

    const multiLinked = await api.createBase({
      workspaceId,
      body: { title: "Multi Linked", linkedTableId: tableA.id },
    });
    const viewA = multiLinked.views[0];
    if (!viewA) throw new Error("Expected initial view of A");
    await api.createBaseView({
      workspaceId,
      baseId: multiLinked.id,
      body: { tableId: tableB.id, name: "B Grid", type: "table" },
    });

    // Both tables and both rows resolve through multiLinked.
    const multiDetail = await api.getBase({ workspaceId, baseId: multiLinked.id });
    expect(multiDetail.tables.map((t) => t.id)).toEqual([tableA.id, tableB.id]);
    expect((await api.getBaseRow({ workspaceId, baseId: multiLinked.id, rowId: rowA.id })).id).toBe(rowA.id);
    expect((await api.getBaseRow({ workspaceId, baseId: multiLinked.id, rowId: rowB.id })).id).toBe(rowB.id);

    const taskS7 = await api.createIssue({
      workspaceId,
      body: { title: "S7 multi-view task", projectId: "prj_catalogue" },
    });
    const linkA = await api.createIssueLink({
      workspaceId,
      issueId: taskS7.id,
      body: { targetKind: "base_row", targetId: rowA.id, targetMeta: { databaseId: multiLinked.id } },
    });
    const linkB = await api.createIssueLink({
      workspaceId,
      issueId: taskS7.id,
      body: { targetKind: "base_row", targetId: rowB.id, targetMeta: { databaseId: multiLinked.id } },
    });
    expect(linkA.label).toBe("Alpha Row");
    expect(linkB.label).toBe("Beta Row");
    for (let i = 0; i < 98; i++) {
      await api.createIssueLink({
        workspaceId,
        issueId: taskS7.id,
        body: { targetKind: "url", url: `https://vanr.dev/s7/${i}` },
      });
    }

    // Remove view of A from multiLinked -> A is no longer exposed on multiLinked, while B remains active.
    await api.deleteBaseView({ workspaceId, baseId: multiLinked.id, viewId: viewA.id });
    expect((await api.getBase({ workspaceId, baseId: multiLinked.id })).tables.map((t) => t.id)).toEqual([
      tableB.id,
    ]);
    await expect(
      api.getBaseRow({ workspaceId, baseId: multiLinked.id, rowId: rowA.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect((await api.getBaseRow({ workspaceId, baseId: multiLinked.id, rowId: rowB.id })).id).toBe(rowB.id);

    const linksAfterDropA = await api.listIssueLinks({ workspaceId, issueId: taskS7.id });
    expect(linksAfterDropA.some((l) => l.id === linkA.id)).toBe(false);
    expect(linksAfterDropA.some((l) => l.id === linkB.id)).toBe(true);
    expect(linksAfterDropA).toHaveLength(99);

    await expect(
      api.createIssueLink({
        workspaceId,
        issueId: taskS7.id,
        body: { targetKind: "base_row", targetId: rowA.id, targetMeta: { databaseId: multiLinked.id } },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    // The dead linkA (view of A removed) is pruned before the 100-link cap -> 1 new URL succeeds, 2nd hits 409.
    const prunedRes = await fetch(
      `http://vanr.test/api/v1/workspaces/${workspaceId}/issues/${taskS7.id}/links`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "url", url: "https://vanr.dev/s7/after-drop-a" }),
      },
    );
    expect(prunedRes.status).toBe(201);
    await expect(
      api.createIssueLink({
        workspaceId,
        issueId: taskS7.id,
        body: { targetKind: "url", url: "https://vanr.dev/s7/over" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "issue.too_many_links" });

    // Deleting baseB now leaves multiLinked with 0 views -> multiLinked is cascade-deleted (404).
    await api.deleteBase({ workspaceId, baseId: baseB.id });
    await expect(api.getBase({ workspaceId, baseId: multiLinked.id })).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });
});

describe("cross-project column guard in Issues and Commands", () => {
  test("offers only the task's own project statuses in Commands for a project task, and only global columns for a projectless task", async () => {
    const server = newServer();
    // Rename prj_catalogue statuses so they are clearly distinct from workspace global columns.
    const catTodo = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_todo");
    const catProgress = server.work.projectStatuses.find((st) => st.id === "col_prj_catalogue_in_progress");
    const roadmapTodo = server.work.projectStatuses.find((st) => st.id === "col_prj_roadmap_todo");
    if (!catTodo || !catProgress || !roadmapTodo) throw new Error("Expected seeded project statuses");
    catTodo.name = "Catalogue queue";
    catProgress.name = "Catalogue press";
    roadmapTodo.name = "Roadmap intake";

    // Attach #1 to prj_catalogue; keep #2 workspace-global (projectId: null).
    const first = server.work.issues.find((issue) => issue.number === 1);
    const second = server.work.issues.find((issue) => issue.number === 2);
    if (!first || !second) throw new Error("Expected seeded issues #1 and #2");
    first.projectId = "prj_catalogue";
    first.columnId = catTodo.id;
    first.status = "todo";
    second.projectId = null;

    const app = await renderApp({ path: ISSUES, signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "To do" });

    // Select project task #1 and open Commands via `.` shortcut.
    const firstLink = screen.getByRole("link", { name: /^#1 Reprint the spring catalogue/ });
    await act(async () => firstLink.focus());
    fireEvent.keyDown(window, { key: "." });

    const dialog1 = await screen.findByRole("dialog", { name: "Commands for #1" });
    await waitFor(() =>
      expect(within(dialog1).getByRole("option", { name: /Move to Catalogue press/ })).toBeDefined(),
    );
    const moveOptions1 = within(dialog1)
      .getAllByRole("option")
      .map((opt) => opt.textContent ?? "")
      .filter((text) => text.startsWith("Move to "));
    // Must contain prj_catalogue statuses and NEVER global "In progress" or other project "Roadmap intake".
    expect(moveOptions1).toContain("Move to Catalogue press");
    expect(moveOptions1).not.toContain("Move to In progress");
    expect(moveOptions1).not.toContain("Move to Roadmap intake");

    // Moving #1 via Commands updates its columnId to Catalogue press.
    await app.user.click(within(dialog1).getByRole("option", { name: "Move to Catalogue press" }));
    await waitFor(() =>
      expect(server.work.issues.find((issue) => issue.number === 1)?.columnId).toBe(catProgress.id),
    );

    // Select workspace-global task #2 and open Commands via `.` shortcut.
    const secondLink = screen.getByRole("link", { name: /^#2 Draft the release notes/ });
    await act(async () => secondLink.focus());
    fireEvent.keyDown(window, { key: "." });

    const dialog2 = await screen.findByRole("dialog", { name: "Commands for #2" });
    const moveOptions2 = within(dialog2)
      .getAllByRole("option")
      .map((opt) => opt.textContent ?? "")
      .filter((text) => text.startsWith("Move to "));
    // Must contain only workspace-global columns, never prj_catalogue or prj_roadmap statuses.
    expect(moveOptions2).toContain("Move to To do");
    expect(moveOptions2).not.toContain("Move to Catalogue queue");
    expect(moveOptions2).not.toContain("Move to Catalogue press");
    expect(moveOptions2).not.toContain("Move to Roadmap intake");
  });
});
