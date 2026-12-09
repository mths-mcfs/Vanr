import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { can } from "@vanr/contract";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors } from "../sectors/fake-sectors.test.ts";
import { optionsFit, optionsOf } from "./NewDebate.tsx";
import { usdText } from "./shared.tsx";

const WORKSPACE = "workspace_birchwood";
const LIST = `/workspace/${WORKSPACE}/debates`;

const METRICS = `${LIST}?view=metrics`;

/** A debate's row: a link named by its question, its sectors and its state. */
const link = (question: string) =>
  screen.queryAllByRole("link").find((each) => each.textContent?.startsWith(question)) ?? null;
const row = (list: ReturnType<typeof within>, question: string) => {
  const found = list.getAllByRole("link").find((each: HTMLElement) => each.textContent?.startsWith(question));
  if (found === undefined) throw new Error(`no row for ${question}`);
  return found;
};

/** A figure of the numbers: the value its row shows beside the label. */
async function figure(label: string): Promise<string | undefined> {
  const numbers = within(await screen.findByRole("list", { name: "How debates went in the last 90 days" }));
  const item = numbers.getAllByRole("listitem").find((each) => each.textContent?.startsWith(label));
  return item?.textContent?.slice(label.length);
}

/**
 * A fake server with the workspace's sectors (Print, which Íris leads and Jonas is in; Support, paused; Shipping;
 * Wholesale, archived) and the server's rule on who seats one: an admin any, anyone else only their own.
 */
function withSectors(server = newServer()) {
  const sectors = new FakeSectors(server);
  server.debates.sectorReader = (userId, role, sectorId) =>
    can(role, "configure") || sectors.members.some((m) => m.sectorId === sectorId && m.userId === userId);
  return { server, sectors };
}

/** Reads everything again, as a socket event would. */
const refresh = (app: Awaited<ReturnType<typeof renderApp>>) =>
  act(async () => {
    await app.runtime.queryClient.invalidateQueries();
  });

describe("the debates", () => {
  test("running first, what waits on the person at the top, then the concluded with how they ended", async () => {
    await renderApp({ path: LIST, signedInAs: "usr_ana" });
    const running = within(await screen.findByRole("list", { name: "Running" }));
    const rows = running.getAllByRole("link");
    // Ana's turn comes first, in amber words: "Your turn".
    expect(rows[0]?.textContent).toContain("Which paper supplier do we keep?");
    expect(within(rows[0] as HTMLElement).getByText("Your turn")).toBeDefined();
    expect(within(row(running, "Should we switch to refillable ink?")).getByText("Arguing")).toBeDefined();
    // Íris opened the stuck one: it says stuck, and the reason waits on its page.
    expect(within(row(running, "Do we open on Saturdays?")).getByText("Stuck")).toBeDefined();
    expect(running.queryByText(/Which logo/) === null).toBe(true);
    const concluded = within(screen.getByRole("list", { name: "Concluded" }));
    expect(
      within(row(concluded, "Which logo goes on the new sign?")).getByText("Verdict accepted"),
    ).toBeDefined();
  });

  test("the search narrows both groups, and the more menu keeps only the debates the person takes part in", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Running" });
    // A participant's name finds the debates they sit at.
    await app.user.type(screen.getByRole("searchbox", { name: "Find a debate" }), "tally");
    await waitFor(() => expect(link("Which paper supplier do we keep?") === null).toBe(true));
    expect(link("Should we switch to refillable ink?") !== null).toBe(true);
    expect(screen.queryByRole("list", { name: "Concluded" }) === null).toBe(true);
    await app.user.type(screen.getByRole("searchbox", { name: "Find a debate" }), "zzz");
    expect(await screen.findByText("Nothing matches. Clear the search or show all debates.")).toBeDefined();
    await app.user.clear(screen.getByRole("searchbox", { name: "Find a debate" }));

    await app.user.click(screen.getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Only the ones I take part in" }));
    await waitFor(() => expect(app.address()).toContain("mine=1"));
    await waitFor(() => expect(link("Do we open on Saturdays?") === null).toBe(true));
    expect(link("Which logo goes on the new sign?") !== null).toBe(true);
    expect(link("Which paper supplier do we keep?") !== null).toBe(true);
  });

  test("a debate in a channel the person doesn't read is not there, nor counted", async () => {
    const server = newServer();
    server.state.channels.push({
      id: "ch_board",
      workspaceId: WORKSPACE,
      name: "board",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    server.debates.debates.push(
      server.debates.make(WORKSPACE, {
        id: "deb_board",
        title: "Do we sell the shop?",
        channelId: "ch_board",
        agentIds: ["agt_scout"],
        status: "done",
        phase: null,
        createdBy: { type: "person", id: "usr_ana" },
        requesterUserId: "usr_ana",
      }),
    );
    const app = await renderApp({ path: LIST, signedInAs: "usr_iris", server });
    const concluded = within(await screen.findByRole("list", { name: "Concluded" }));
    expect(concluded.getByRole("link", { name: /Which logo goes on the new sign\?/ })).toBeDefined();
    expect(link("Do we sell the shop?") === null).toBe(true);
    await app.user.click(screen.getByRole("link", { name: "How debates went in the last 90 days" }));
    expect(await figure("Concluded")).toBe("1");
  });

  test("the numbers show spend only to who may see it", async () => {
    const asOwner = await renderApp({ path: METRICS, signedInAs: "usr_ana" });
    expect(await screen.findByText("Average cost per debate")).toBeDefined();
    expect(screen.getByText("$0.0123")).toBeDefined();
    asOwner.unmount();

    await renderApp({ path: METRICS, signedInAs: "usr_iris" });
    await screen.findByText("Verdict accepted");
    expect(screen.queryByText("Average cost per debate") === null).toBe(true);
  });

  test("the numbers are written in the person's language, and count what moved", async () => {
    const server = newServer();
    const logo = server.debates.debates.find((each) => each.id === "deb_logo");
    if (logo === undefined) throw new Error("the seed has no logo debate");
    logo.posts = [
      server.debates.post("pst_a", 1, { type: "agent", id: "agt_ledger" }, "B", "Convinced.", {
        ...server.debates.claim("Round mark", 0.7),
        changed: true,
      }),
    ];
    for (let n = 0; n < 1233; n++)
      server.debates.debates.push(
        server.debates.make(WORKSPACE, { id: `deb_old${n}`, title: `Old ${n}`, status: "done", phase: null }),
      );
    await renderApp({ path: METRICS, signedInAs: "usr_ana", server });
    expect(await figure("Concluded")).toBe("1,234");
    expect(screen.getByText("1 of 1 challenged")).toBeDefined();
  });

  test("the numbers that did not load say so and load on retry", async () => {
    const server = newServer();
    server.force("listDebateMetrics", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: METRICS, signedInAs: "usr_ana", server });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.includes("The numbers could not be loaded")).toBe(true);
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Verdict accepted")).toBeDefined();
  });

  test("no debates yet: one sentence and the way to start one", async () => {
    const server = newServer();
    server.debates.debates = [];
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(
      await screen.findByText("No debates yet. Ask a question and pick the sectors that argue it."),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Start a debate" })).toBeDefined();
  });

  test("a list that did not load says so and loads on retry", async () => {
    const server = newServer();
    server.force("listDebates", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The debates could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: /Which paper supplier do we keep\?/ })).toBeDefined();
  });

  test("a debate that changes elsewhere shows here without a reload", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana" });
    const running = within(await screen.findByRole("list", { name: "Running" }));
    const ink = app.server.debates.debates.find((each) => each.id === "deb_ink");
    if (ink === undefined) throw new Error("the seed has no ink debate");
    Object.assign(ink, {
      status: "stalled",
      phase: null,
      stallInfo: { agentId: "agt_tally", pseudonym: null, reason: "Out of time", round: 0 },
    });
    await act(async () => app.server.emit(WORKSPACE, { type: "debate.updated", debateId: "deb_ink" }));
    // Ana opened the ink debate: now it is stuck and waits on her.
    await waitFor(() =>
      expect(within(row(running, "Should we switch to refillable ink?")).getByText("Stuck")).toBeDefined(),
    );
  });
});

describe("starting a debate", () => {
  test("two sectors and a person, in the order picked, then the debate's page", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    expect(form.getByText("Pick a sector to see what this can cost.")).toBeDefined();
    // No agent is offered: sectors sit at the table, and the Principal Agent sums it up.
    expect(form.queryByRole("switch", { name: "Scout" }) === null).toBe(true);
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Do we print on recycled paper?");
    await app.user.click(await form.findByRole("switch", { name: "Shipping" }));
    await app.user.click(form.getByRole("switch", { name: "Print" }));
    expect(form.getByRole("switch", { name: "1. Shipping" })).toBeDefined();
    expect(form.getByRole("switch", { name: "2. Print" })).toBeDefined();
    await app.user.click(form.getByRole("switch", { name: "Íris Valença" }));
    expect(form.getByRole("switch", { name: "3. Íris Valença" })).toBeDefined();
    // How it runs is one row: its settings open as a sub-view of the form, and what was typed stays.
    const runs = form.getByRole("link", { name: /^How it runs/ });
    expect(runs.textContent).toContain("A decision, default rounds");
    await app.user.click(runs);
    await chooseOption(app, await form.findByRole("combobox", { name: "Rounds of challenge" }), "2 rounds");
    await app.user.click(screen.getByRole("link", { name: "Start a debate" }));
    expect(((await form.findByRole("textbox", { name: /^Question/ })) as HTMLInputElement).value).toBe(
      "Do we print on recycled paper?",
    );
    expect(form.getByRole("switch", { name: "1. Shipping" }).getAttribute("aria-checked")).toBe("true");
    expect(form.getByRole("link", { name: /^How it runs/ }).textContent).toContain("A decision, 2 rounds");
    // The owner sees the ceiling in dollars: 2 sectors × 3 rounds + the synthesis.
    expect(await form.findByText("At most 7 model calls, up to $0.2975")).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(app.address().startsWith(`/workspace/${WORKSPACE}/debates/deb`)).toBe(true));
    const made = app.server.debates.debates.at(-1);
    expect(made?.title).toBe("Do we print on recycled paper?");
    // A blank goal is the question.
    expect(made?.goal).toBe("Do we print on recycled paper?");
    expect(made?.roundLimit).toBe(2);
    expect(made?.agentIds).toEqual([]);
    expect(made?.sectorIds).toEqual(["sec_shipping", "sec_print"]);
    expect(made?.speakers).toEqual([
      { type: "sector", id: "sec_shipping" },
      { type: "sector", id: "sec_print" },
      { type: "person", id: "usr_iris" },
    ]);
    expect(made?.userIds).toEqual(["usr_iris"]);
    // The page shows each sector at the table by name.
    const table = within(await screen.findByRole("list", { name: "At the table" }));
    expect(table.getByText(/Shipping/)).toBeDefined();
    expect(table.getByText(/Print/)).toBeDefined();
  });

  test("a sector archived while the form is open no longer counts", async () => {
    const { server, sectors } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    await app.user.click(form.getByRole("switch", { name: "Shipping" }));
    expect(await form.findByText("At most 5 model calls, up to $0.2125")).toBeDefined();
    const shipping = sectors.sectors.find((sector) => sector.id === "sec_shipping");
    if (shipping === undefined) throw new Error("the seed has no Shipping");
    shipping.archivedAt = "2026-11-14T12:00:00.000Z";
    await refresh(app);
    await waitFor(() => expect(form.queryByRole("switch", { name: /Shipping/ }) === null).toBe(true));
    expect(form.getByText("Shipping is no longer available and was taken off the table.")).toBeDefined();
    // Only Print is left at the table: the ceiling and what is sent drop Shipping.
    expect(await form.findByText("At most 3 model calls, up to $0.1275")).toBeDefined();
    // Shipping coming back doesn't bring the pick back: it stays off the table until picked again.
    shipping.archivedAt = null;
    await refresh(app);
    const back = await form.findByRole("switch", { name: "Shipping" });
    expect(back.getAttribute("aria-checked")).toBe("false");
    expect(form.getByRole("switch", { name: "1. Print" })).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(app.address().startsWith(`/workspace/${WORKSPACE}/debates/deb`)).toBe(true));
    expect(app.server.debates.debates.at(-1)?.sectorIds).toEqual(["sec_print"]);
  });

  test("a pick that left the lists comes back unpicked, so the table never goes over", async () => {
    const { server, sectors } = withSectors();
    const base = sectors.sectors.find((sector) => sector.id === "sec_shipping");
    if (base === undefined) throw new Error("the seed has no Shipping");
    const names = ["Ash", "Birch", "Cedar", "Dogwood", "Elm", "Fir"];
    for (const name of names)
      sectors.sectors.push({ ...base, id: `sec_${name.toLowerCase()}`, name, slug: name.toLowerCase() });
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which tree?");
    for (const name of ["Shipping", "Print", ...names])
      await app.user.click(await form.findByRole("switch", { name }));
    // Shipping leaves while the form is open, and a ninth sector takes its place.
    base.archivedAt = "2026-11-14T12:00:00.000Z";
    await refresh(app);
    await waitFor(() => expect(form.queryByRole("switch", { name: /Shipping/ }) === null).toBe(true));
    await app.user.click(form.getByRole("switch", { name: "Support" }));
    expect(form.getByRole("button", { name: "Start" }).hasAttribute("disabled")).toBe(false);
    // Shipping comes back, but not picked: it left the table and stays off it, so the table stays at eight.
    base.archivedAt = null;
    await refresh(app);
    const back = await form.findByRole("switch", { name: "Shipping" });
    expect(back.getAttribute("aria-checked")).toBe("false");
    expect(back.hasAttribute("disabled")).toBe(true);
    expect(form.getByRole("button", { name: "Start" }).hasAttribute("disabled")).toBe(false);
  });

  test("a person removed from the workspace leaves the table, and the order closes up", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    await app.user.click(await form.findByRole("switch", { name: /Íris/ }));
    await app.user.click(await form.findByRole("switch", { name: /Tomás/ }));
    expect(form.getByRole("switch", { name: "3. Tomás Eriksen" })).toBeDefined();
    const at = app.server.state.members.findIndex(
      (m) => m.workspaceId === WORKSPACE && m.userId === "usr_iris",
    );
    app.server.state.members.splice(at, 1);
    await refresh(app);
    await waitFor(() => expect(form.queryByRole("switch", { name: /Íris/ }) === null).toBe(true));
    expect(form.getByRole("switch", { name: "2. Tomás Eriksen" })).toBeDefined();
    expect(form.getByText("Íris Valença is no longer available and was taken off the table.")).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(app.address().startsWith(`/workspace/${WORKSPACE}/debates/deb`)).toBe(true));
    const made = app.server.debates.debates.at(-1);
    expect(made?.userIds).toEqual(["usr_tomas"]);
    expect(made?.speakers).toEqual([
      { type: "sector", id: "sec_print" },
      { type: "person", id: "usr_tomas" },
    ]);
  });

  test("a member is offered only their own sectors and sees how many calls it can take, never the money", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_iris", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    // Íris leads Print: Shipping and Support aren't hers to seat.
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    expect(form.queryByRole("switch", { name: "Shipping" }) === null).toBe(true);
    expect(form.queryByRole("switch", { name: "Support" }) === null).toBe(true);
    expect(await form.findByText("At most 3 model calls")).toBeDefined();
    expect(form.queryByText(/\$/) === null).toBe(true);
  });

  test("wrong answers, cap and deadline hold the form, and say why", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    const start = form.getByRole("button", { name: "Start" });
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    expect(start.hasAttribute("disabled")).toBe(false);

    await app.user.click(form.getByRole("link", { name: /^How it runs/ }));
    await app.user.type(await form.findByRole("textbox", { name: "Possible answers" }), "Laser\n Laser \n");
    expect(
      form.getByText("Give 2 to 8 different answers of up to 200 characters each, or none."),
    ).toBeDefined();
    expect(start.hasAttribute("disabled")).toBe(true);
    await app.user.type(form.getByRole("textbox", { name: "Possible answers" }), "\nInkjet");
    expect(start.hasAttribute("disabled")).toBe(false);

    await app.user.type(form.getByRole("textbox", { name: "Spending cap (%)" }), "250");
    expect(form.getByText("Use a number from 0.1 to 100.")).toBeDefined();
    expect(start.hasAttribute("disabled")).toBe(true);
    await app.user.clear(form.getByRole("textbox", { name: "Spending cap (%)" }));

    const deadline = form.getByLabelText("Deadline");
    await app.user.type(deadline, "2020-01-01T10:00");
    expect(form.getByText("Pick a moment in the future.")).toBeDefined();
    expect(start.hasAttribute("disabled")).toBe(true);
    // Back on the form, the row says something in it holds the start.
    await app.user.click(screen.getByRole("link", { name: "Start a debate" }));
    expect((await form.findByRole("link", { name: /^How it runs/ })).textContent).toContain(
      "Something here needs fixing",
    );
  });

  test("a refused start stays in the form with the server's reason", async () => {
    const { server } = withSectors();
    server.force("createDebate", { kind: "error", status: 400, code: "debate.sector_repeated" }, 1);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    await app.user.click(form.getByRole("button", { name: "Start" }));
    expect(await form.findByText("Seat each sector once.")).toBeDefined();
    expect(form.getByRole("textbox", { name: /^Question/ })).toBeDefined();
    expect(server.debates.debates.some((row) => row.title === "Which printer first?")).toBe(false);
  });

  test("two clicks on Start before the screen redraws open one debate", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    const start = form.getByRole("button", { name: "Start" });
    // Both in the same tick: the button's pending state has not reached the screen yet.
    await act(async () => {
      fireEvent.click(start);
      fireEvent.click(start);
    });
    await waitFor(() => expect(app.address().startsWith(`/workspace/${WORKSPACE}/debates/deb`)).toBe(true));
    expect(app.server.calls.filter((call) => call.method === "createDebate").length).toBe(1);
  });

  test("no sector to seat: the form says why, and archived sectors are never offered", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_tomas", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    expect(await form.findByText(/You aren't in any sector yet/)).toBeDefined();
    app.unmount();
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const admin = within(await screen.findByRole("form", { name: "Start a debate" }));
    expect(await admin.findByRole("switch", { name: "Print" })).toBeDefined();
    expect(admin.queryByRole("switch", { name: "Wholesale" }) === null).toBe(true);
  });

  test("the sectors that did not load say so and load on retry", async () => {
    const { server } = withSectors();
    server.force("listSectors", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    expect(await form.findByText("The sectors could not be loaded")).toBeDefined();
    await app.user.click(form.getAllByRole("button", { name: "Retry" })[0] as HTMLElement);
    expect(await form.findByRole("switch", { name: "Print" })).toBeDefined();
  });

  test("money the server leaves out is never shown as zero", () => {
    expect(usdText(null, "en")).toBe(null);
    expect(usdText(undefined, "en")).toBe(null);
    expect(usdText(0.0123, "en")).toBe("$0.0123");
  });

  test("the answers are trimmed and repeats dropped, and a long one is refused, never cut", () => {
    expect(optionsOf(" Yes \n\nno\nYes\n")).toEqual(["Yes", "no"]);
    const long = "a".repeat(201);
    expect(optionsOf(`Yes\n${long}`)).toEqual(["Yes", long]);
    expect(optionsFit(["Yes", long])).toBe(false);
    expect(optionsFit(["Yes", "a".repeat(200)])).toBe(true);
    expect(optionsFit([])).toBe(true);
    expect(optionsFit(["Yes"])).toBe(false);
    // Counted as the server counts, in characters: an emoji is one, never half of one.
    expect(optionsFit(["Yes", `${"a".repeat(199)}😀😀`])).toBe(false);
    expect(optionsFit(["Yes", "😀".repeat(150)])).toBe(true);
  });

  test("a new table's cost never shows the last table's figure while it loads", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    expect(await form.findByText("At most 3 model calls, up to $0.1275")).toBeDefined();
    const held = server.hold("estimateDebate");
    await app.user.click(form.getByRole("switch", { name: "Shipping" }));
    expect(await form.findByText("Working out the cost…")).toBeDefined();
    expect(form.queryByText("At most 3 model calls, up to $0.1275") === null).toBe(true);
    held.release();
    expect(await form.findByText("At most 5 model calls, up to $0.2125")).toBeDefined();
  });

  test("roles and the calibrated style go with the start, and a table with no sector debating can't start", async () => {
    const { server } = withSectors();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Start a debate" }));
    const form = within(await screen.findByRole("form", { name: "Start a debate" }));
    // Nobody sits yet: there is no one to give a role to, so no roles group.
    expect(form.queryAllByRole("heading", { name: "Roles" }).length).toBe(0);
    await app.user.type(form.getByRole("textbox", { name: /^Question/ }), "Which printer first?");
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    await app.user.click(form.getByRole("switch", { name: "Shipping" }));
    const start = form.getByRole("button", { name: "Start" });

    await chooseOption(app, form.getByRole("combobox", { name: "Role of Print" }), "Devil's advocate");
    await chooseOption(app, form.getByRole("combobox", { name: "Role of Shipping" }), "Devil's advocate");
    expect(form.getByRole("alert").textContent).toBe("Keep at least one sector as a debater.");
    expect(start.hasAttribute("disabled")).toBe(true);

    await chooseOption(app, form.getByRole("combobox", { name: "Role of Shipping" }), "Debater");
    expect(form.queryByText("Keep at least one sector as a debater.") === null).toBe(true);
    await app.user.click(form.getByRole("link", { name: /^How it runs/ }));
    await chooseOption(app, await form.findByRole("combobox", { name: "How they argue" }), "Calibrated");
    await app.user.click(start);
    await waitFor(() => expect(app.address().startsWith(`/workspace/${WORKSPACE}/debates/deb`)).toBe(true));
    const call = app.server.calls.filter((each) => each.method === "createDebate").at(-1);
    expect(call?.params).toMatchObject({
      style: "calibrated",
      roles: [{ speaker: { type: "sector", id: "sec_print" }, role: "devil" }],
    });
  });
});

describe("the fake follows the server", () => {
  const server = newServer();
  const ops = server.debates.operations();
  const as = (userId: string) => server.sessionFor(userId);
  /** Calls one of the fake's operations directly, as the person. */
  const call = (name: string, params: Record<string, unknown>, userId = "usr_ana") => {
    const operation = ops[name];
    if (operation === undefined) throw new Error(`the fake has no ${name}`);
    return operation({ workspaceId: WORKSPACE, ...params }, as(userId));
  };
  const open = (body: Record<string, unknown>, userId = "usr_ana") =>
    call("createDebate", { title: "Q", goal: "G", agentIds: ["agt_scout"], ...body }, userId);

  test("a speaker who isn't an agent or member of the workspace is refused", () => {
    expect(open({ speakers: [{ type: "agent", id: "agt_fjell" }] }).status).toBe(404);
    expect(open({ speakers: [{ type: "person", id: "usr_noor" }] }).status).toBe(404);
  });

  test("whoever holds a speaker slot takes part, and so sees the debate", () => {
    server.state.channels.push({
      id: "ch_board",
      workspaceId: WORKSPACE,
      name: "board",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    const made = open({ channelId: "ch_board", speakers: [{ type: "person", id: "usr_iris" }] });
    expect(made.status).toBe(201);
    const id = (made.body as { id: string }).id;
    expect(call("getDebate", { debateId: id }, "usr_iris").status).toBe(200);
    expect(call("getDebate", { debateId: id }, "usr_tomas").status).toBe(404);
  });

  test("more than 20 speaker slots are refused", () => {
    const slots = Array.from({ length: 21 }, () => ({ type: "agent", id: "agt_scout" }));
    expect(open({ speakers: slots }).status).toBe(400);
  });

  test("a debate from an issue of a private channel stays in that channel", () => {
    server.state.channels.push({
      id: "ch_back",
      workspaceId: WORKSPACE,
      name: "back-office",
      topic: "",
      isGeneral: false,
      visibility: "private",
      budgetPerMonthUsd: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      memberIds: ["usr_ana"],
    });
    const issue = server.work.issues[0];
    if (issue === undefined) throw new Error("the seed has no issue");
    issue.channelId = "ch_back";
    const made = open({ sourceIssueId: issue.id });
    expect(made.status).toBe(201);
    expect((made.body as { channelId: string }).channelId).toBe("ch_back");
    expect(open({ sourceIssueId: issue.id, channelId: "ch_general" }).status).toBe(400);
    // Someone who doesn't read the channel can't open a debate from its issue.
    expect(open({ sourceIssueId: issue.id }, "usr_iris").status).toBe(404);
  });

  test("an archived agent adds nothing to the estimate", () => {
    const ledger = server.agents.find((agent) => agent.id === "agt_ledger");
    if (ledger === undefined) throw new Error("the seed has no Ledger");
    ledger.archivedAt = "2026-11-01T00:00:00.000Z";
    const answer = call("estimateDebate", { agentIds: "agt_scout,agt_ledger", rounds: "1" });
    expect((answer.body as { calls: number }).calls).toBe(3);
  });

  test("spend goes only to who may see usage", () => {
    const read = (userId: string) =>
      (call("getDebate", { debateId: "deb_logo" }, userId).body as { spentUsd: number | null }).spentUsd;
    expect(read("usr_ana")).toBe(0.0123);
    expect(read("usr_iris")).toBe(null);
    const mean = (userId: string) =>
      (call("listDebateMetrics", { days: "90" }, userId).body as { meanCostUsd: number | null }).meanCostUsd;
    expect(mean("usr_iris")).toBe(null);
    expect(typeof mean("usr_ana")).toBe("number");
  });

  test("a turn can't be skipped while the synthesis is being written", () => {
    const paper = server.debates.debates.find((row) => row.id === "deb_paper");
    if (paper === undefined) throw new Error("the seed has no paper debate");
    paper.phase = "concluding";
    expect(call("skipDebate", { debateId: "deb_paper" }).status).toBe(409);
  });

  test("a step longer than the server takes is refused", () => {
    const long = "a".repeat(301);
    expect(call("createDebateIssue", { debateId: "deb_logo", items: [{ title: long }] }).status).toBe(400);
    expect(call("createDebateIssue", { debateId: "deb_logo", items: [] }).status).toBe(400);
  });

  test("each issue is linked to the debate as soon as it is made", () => {
    const logo = server.debates.debates.find((row) => row.id === "deb_logo");
    if (logo === undefined) throw new Error("the seed has no logo debate");
    expect(logo.format).toBe("plan");
    const before = logo.issues.length;
    // The second title passes the debate's count (code points) but not the issue store's (UTF-16 units).
    const answer = call("createDebateIssue", {
      debateId: "deb_logo",
      items: [{ title: "Book the sign maker" }, { title: "😀".repeat(151) }],
    });
    expect(answer.status).toBe(400);
    expect(logo.issues.length).toBe(before + 1);
    expect(logo.issues.at(-1)?.title).toBe("Book the sign maker");
  });

  test("a round's majority groups answers by their key, as the server does", () => {
    const paper = server.debates.debates.find((row) => row.id === "deb_paper");
    if (paper === undefined) throw new Error("the seed has no paper debate");
    paper.posts.push(
      server.debates.post(
        "pst_k1",
        2,
        { type: "person", id: "usr_ana" },
        null,
        "A",
        server.debates.claim("Yes", null),
      ),
      server.debates.post(
        "pst_k2",
        2,
        { type: "person", id: "usr_jonas" },
        null,
        "B",
        server.debates.claim("yes", null),
      ),
      server.debates.post(
        "pst_k3",
        2,
        { type: "agent", id: "agt_scout" },
        "A",
        "C",
        server.debates.claim("No", null),
      ),
    );
    const majority = server.debates.roundMajority(paper, ["pst_k1", "pst_k2", "pst_k3"]);
    expect(majority?.winner).toBe("Yes");
    expect(majority?.groups.map((group) => [group.answer, group.count])).toEqual([
      ["Yes", 2],
      ["No", 1],
    ]);
  });
});
