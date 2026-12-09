// The proposals page against the fake server. In Birchwood, Scout (Ana's) proposes to end its answers
// with the shop's hours, and Ledger's change to the workspace's context went stale. Each proposal is a
// group decided in place; the decided ones follow under their own label.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/proposals";
const card = (name: string) => screen.findByRole("article", { name });
const absent = (element: HTMLElement | null) => element === null;
const titles = () => screen.getAllByRole("article").map((each) => each.getAttribute("aria-label"));

describe("the proposals page", () => {
  test("pending first, the diff from today's text, and what only can be refused", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    const tone = await card("Answer print questions with the shop's hours");
    expect(
      within(tone).getByRole("heading", { name: "Answer print questions with the shop's hours" }),
    ).toBeDefined();
    expect(within(tone).getByText("Instructions of Scout, proposed 2 hours ago")).toBeDefined();
    expect(within(tone).getByText("Three people asked for the hours this week.")).toBeDefined();
    expect(within(tone).getByText("Added:", { exact: false }).closest("[data-kind]")?.textContent).toBe(
      "Added: + End with the opening hours: 9 to 18.\n",
    );
    expect(within(tone).getByRole("button", { name: "Change the instructions" })).toBeDefined();
    expect(within(tone).getByRole("button", { name: "Refuse" })).toBeDefined();

    const stale = await card("Mention the new address");
    expect(within(stale).getByText("Out of date")).toBeDefined();
    expect(within(stale).getByText(/can only be refused/)).toBeDefined();
    expect(absent(within(stale).queryByRole("button", { name: "Change the context" }))).toBe(true);
    expect(within(stale).getByRole("button", { name: "Refuse" })).toBeDefined();
    // No count and no picker among agents: the groups are the page.
    expect(absent(screen.queryByText(/to decide\./))).toBe(true);
    expect(absent(screen.queryByRole("combobox"))).toBe(true);
    expect(document.title).toBe("Proposals | Birchwood Labs | Vanr");
    expect(screen.getByRole("heading", { level: 1, name: "Proposals" }).className).toBe("vr-visually-hidden");
  });

  test("accept after editing: the edited text is what is applied, then undo and redo it", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    const tone = await card("Answer print questions with the shop's hours");
    await app.user.click(within(tone).getByRole("button", { name: "Edit the final text" }));
    const final = within(tone).getByRole("textbox", { name: "Final text" });
    await app.user.clear(final);
    await app.user.type(final, "You help the print shop.{enter}Be brief.{enter}Open 9 to 17.");
    await app.user.click(within(tone).getByRole("button", { name: "Change the instructions" }));
    // Accepted moves under "Decided": the stale one is still pending, so it comes first.
    const decided = await screen.findByRole("list", { name: "Decided" });
    const applied = await within(decided).findByRole("article", {
      name: "Answer print questions with the shop's hours",
    });
    expect(await within(applied).findByText("Accepted by Ana Beatriz Souza.")).toBeDefined();
    expect(app.server.control.proposals[0]?.proposal.after).toBe(
      "You help the print shop.\nBe brief.\nOpen 9 to 17.",
    );
    expect(titles()).toEqual(["Mention the new address", "Answer print questions with the shop's hours"]);

    await app.user.click(within(applied).getByRole("button", { name: "Undo" }));
    expect(await within(applied).findByText("Undone: the text is back to what it was.")).toBeDefined();
    await app.user.click(within(applied).getByRole("button", { name: "Redo" }));
    await waitFor(() =>
      expect(absent(within(applied).queryByText("Undone: the text is back to what it was."))).toBe(true),
    );
    expect(app.server.control.proposals[0]?.proposal.undone).toBe(false);
  });

  test("a proposal that went stale meanwhile: the failed accept reads the list again", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    const tone = await card("Answer print questions with the shop's hours");
    const stored = app.server.control.proposals[0]?.proposal;
    if (stored === undefined) throw new Error("no proposal");
    stored.stale = true;
    await app.user.click(within(tone).getByRole("button", { name: "Change the instructions" }));
    expect(
      await screen.findByText("The text changed since this was proposed, so it can only be refused."),
    ).toBeDefined();
    expect(await within(tone).findByText(/can only be refused\. Ask the agent/)).toBeDefined();
    expect(absent(within(tone).queryByRole("button", { name: "Change the instructions" }))).toBe(true);
  });

  test("refusing becomes a lesson", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    const stale = await card("Mention the new address");
    await app.user.click(within(stale).getByRole("button", { name: "Refuse" }));
    expect(await screen.findByText("Rejected. The agent learns from it.")).toBeDefined();
    const decided = await screen.findByRole("list", { name: "Decided" });
    const refused = within(decided).getByRole("article", { name: "Mention the new address" });
    expect(within(refused).getByText("Rejected by Ana Beatriz Souza.")).toBeDefined();
    expect(within(refused).getByText("Rejected")).toBeDefined();
  });

  test("a member sees the wait, not the decision", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_iris" });
    const tone = await card("Answer print questions with the shop's hours");
    expect(within(tone).getByText("Waiting for someone who can decide.")).toBeDefined();
    expect(absent(within(tone).queryByRole("button", { name: /Change|Refuse|Edit/ }))).toBe(true);
  });

  test("nothing waiting: one sentence, and the decided ones below", async () => {
    const server = newServer();
    for (const each of server.control.proposals) each.proposal.status = "rejected";
    await renderApp({ path: PATH, server, signedInAs: "usr_ana" });
    expect(await screen.findByText("Nothing waits for a decision.")).toBeDefined();
    expect(within(screen.getByRole("list", { name: "Decided" })).getAllByRole("article")).toHaveLength(2);
  });

  test("no proposals yet", async () => {
    const empty = newServer();
    empty.control.proposals = [];
    await renderApp({ path: PATH, server: empty, signedInAs: "usr_ana" });
    expect(await screen.findByText("No proposals yet")).toBeDefined();
  });

  test("a list that failed to load says so and tries again", async () => {
    const server = newServer();
    server.force("listProposals", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const app = await renderApp({ path: PATH, server, signedInAs: "usr_ana" });
    expect(await screen.findByText("The proposals could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await card("Mention the new address")).toBeDefined();
  });
});
