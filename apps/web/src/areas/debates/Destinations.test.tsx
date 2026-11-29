import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type { DebateDestination } from "@vanr/contract";
import { newServer, renderApp } from "../../../test/app.tsx";

const WORKSPACE = "workspace_birchwood";
const PAGE = (id: string) => `/workspace/${WORKSPACE}/debates/${id}`;

type Server = ReturnType<typeof newServer>;

const logoOf = (server: Server) => {
  const row = server.debates.debates.find((each) => each.id === "deb_logo");
  if (row === undefined) throw new Error("the seed has no logo debate");
  return row;
};

const proposal = (fields: Partial<DebateDestination> = {}): DebateDestination => ({
  id: "ddest_sign",
  kind: "wiki",
  title: "Sign rules",
  body: "The round mark goes on every sign.",
  status: "proposed",
  proposedBy: { type: "agent", id: "agt_scout" },
  payloadHash: "hash-of-the-proposal",
  ...fields,
});

const withProposal = (fields: Partial<DebateDestination> = {}) => {
  const server = newServer();
  logoOf(server).destinations = [proposal(fields)];
  return server;
};

const section = async () => within(await screen.findByRole("region", { name: "Where the verdict goes" }));

describe("the veto", () => {
  test("whoever runs the debate vetoes with a reason, and the verdict then creates nothing", async () => {
    const server = withProposal();
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Veto the verdict" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Veto the verdict?" }));
    const confirm = dialog.getByRole("button", { name: "Veto" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await app.user.type(dialog.getByRole("textbox", { name: /^Why/ }), "  The sign budget was cut.  ");
    await app.user.click(confirm);
    expect(
      await screen.findByText(/^Vetoed by Ana Beatriz Souza, .*: “The sign budget was cut\.”$/),
    ).toBeDefined();
    expect(app.server.calls.filter((c) => c.method === "vetoDebate").at(-1)?.params).toMatchObject({
      debateId: "deb_logo",
      reason: "The sign budget was cut.",
    });
    const dest = await section();
    expect(dest.getByText("Refused")).toBeDefined();
    expect(dest.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
    expect(dest.queryByText("Propose a destination") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Veto the verdict" }) === null).toBe(true);
  });

  test("a person who neither sits at the table nor runs it can't veto", async () => {
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Which logo goes on the new sign?" });
    expect(screen.queryByRole("button", { name: "Veto the verdict" }) === null).toBe(true);
  });
});

describe("a verdict's destinations", () => {
  test("creating a page sends the hash of the proposal shown, and the page is linked once made", async () => {
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server: withProposal() });
    const item = within(await screen.findByRole("article", { name: "Wiki page: Sign rules" }));
    await app.user.click(item.getByRole("button", { name: "Create the page" }));
    expect(await item.findByText("Created")).toBeDefined();
    const call = app.server.calls.filter((c) => c.method === "approveDebateDestination").at(-1);
    expect(call?.params).toMatchObject({ destinationId: "ddest_sign", payloadHash: "hash-of-the-proposal" });
    expect(call?.params.title === undefined && call?.params.body === undefined).toBe(true);
    expect(item.getByRole("link", { name: "Open it" })).toBeDefined();
    expect(item.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
  });

  test("an edit made first goes on top of the proposal, which keeps its hash", async () => {
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server: withProposal() });
    const item = within(await screen.findByRole("article", { name: "Wiki page: Sign rules" }));
    await app.user.click(item.getByRole("button", { name: "Edit first" }));
    const title = item.getByRole("textbox", { name: "Title" });
    await app.user.clear(title);
    await app.user.type(title, "Shop sign rules");
    await app.user.click(item.getByRole("button", { name: "Create the page" }));
    await waitFor(() =>
      expect(app.server.calls.some((c) => c.method === "approveDebateDestination")).toBe(true),
    );
    const call = app.server.calls.filter((c) => c.method === "approveDebateDestination").at(-1);
    expect(call?.params).toMatchObject({ payloadHash: "hash-of-the-proposal", title: "Shop sign rules" });
    expect(call?.params.body === undefined).toBe(true);
  });

  test("an edit that empties the title or the text can't be created", async () => {
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server: withProposal() });
    const item = within(await screen.findByRole("article", { name: "Wiki page: Sign rules" }));
    await app.user.click(item.getByRole("button", { name: "Edit first" }));
    await app.user.clear(item.getByRole("textbox", { name: "Title" }));
    expect(item.getByRole("button", { name: "Create the page" }).hasAttribute("disabled")).toBe(true);
    expect(app.server.calls.some((c) => c.method === "approveDebateDestination")).toBe(false);
  });

  test("a proposal that changed since it was shown is refused with the reason", async () => {
    const server = withProposal();
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    const item = within(await screen.findByRole("article", { name: "Wiki page: Sign rules" }));
    server.force(
      "approveDebateDestination",
      { kind: "error", status: 409, code: "debate.destination_changed" },
      1,
    );
    await app.user.click(item.getByRole("button", { name: "Create the page" }));
    expect(await screen.findByText("The proposal changed. Review it again.")).toBeDefined();
    expect(item.getByText("Proposed")).toBeDefined();
  });

  test("a refused proposal creates nothing and can't be created after", async () => {
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server: withProposal() });
    const item = within(await screen.findByRole("article", { name: "Wiki page: Sign rules" }));
    await app.user.click(item.getByRole("button", { name: "Refuse" }));
    expect(await item.findByText("Refused")).toBeDefined();
    expect(item.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
    expect(app.server.calls.some((c) => c.method === "approveDebateDestination")).toBe(false);
  });

  test("before the verdict is accepted nothing can be created from it", async () => {
    const server = withProposal();
    logoOf(server).verdictState = null;
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    const dest = await section();
    expect(dest.getByText("Accept the verdict to create anything from it.")).toBeDefined();
    expect(dest.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
  });

  test("a person who doesn't run the debate sees the proposals and can't act on them", async () => {
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_iris", server: withProposal() });
    const dest = await section();
    expect(dest.getByRole("article", { name: "Wiki page: Sign rules" })).toBeDefined();
    expect(dest.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
    expect(dest.queryByRole("button", { name: "Refuse" }) === null).toBe(true);
    expect(dest.queryByText("Propose a destination") === null).toBe(true);
  });

  test("whoever runs the debate proposes one, which waits for their click", async () => {
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana" });
    const dest = await section();
    await app.user.click(dest.getByText("Propose a destination"));
    await app.user.type(dest.getByRole("textbox", { name: "Title" }), "Logo rules");
    await app.user.type(dest.getByRole("textbox", { name: "Text" }), "Use the round mark.");
    await app.user.click(dest.getByRole("button", { name: "Propose" }));
    const item = within(await dest.findByRole("article", { name: "Wiki page: Logo rules" }));
    expect(item.getByText("Proposed")).toBeDefined();
    expect(
      app.server.calls.filter((c) => c.method === "proposeDebateDestination").at(-1)?.params,
    ).toMatchObject({
      kind: "wiki",
      title: "Logo rules",
      body: "Use the round mark.",
    });
    expect(app.server.calls.some((c) => c.method === "approveDebateDestination")).toBe(false);
  });

  test("a debate of a private channel says it can't become a page or an issue", async () => {
    const server = withProposal();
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
    logoOf(server).channelId = "ch_board";
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    const dest = await section();
    expect(dest.getByText(/in a private channel/)).toBeDefined();
    expect(dest.queryByRole("button", { name: "Create the page" }) === null).toBe(true);
    expect(dest.queryByText("Propose a destination") === null).toBe(true);
  });
});
