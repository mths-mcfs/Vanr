import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors } from "../sectors/fake-sectors.test.ts";

const WORKSPACE = "workspace_birchwood";
const PAGE = (id: string) => `/workspace/${WORKSPACE}/debates/${id}`;

const debateOf = (server: ReturnType<typeof newServer>, id: string) => {
  const row = server.debates.debates.find((each) => each.id === id);
  if (row === undefined) throw new Error(`the seed has no ${id}`);
  return row;
};

function seat(name: string): HTMLElement {
  const table = within(screen.getByRole("list", { name: "At the table" }));
  const found = table.getAllByRole("listitem").find((item) => item.textContent?.includes(name));
  if (found === undefined) throw new Error(`no seat for ${name}`);
  return found;
}

describe("the people's vote", () => {
  test("a person votes apart from the agents, changes nothing else, and takes the vote back", async () => {
    const app = await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_ana" });
    const vote = within(await screen.findByRole("group", { name: "The people's vote" }));
    expect(vote.getByText(/decides nothing on its own/)).toBeDefined();
    await chooseOption(app, vote.getByRole("combobox", { name: "Your vote" }), "Northpaper");
    await app.user.click(vote.getByRole("button", { name: "Vote" }));
    expect(await vote.findByText("You voted: Northpaper")).toBeDefined();
    expect(app.server.calls.filter((c) => c.method === "voteDebate").at(-1)?.params).toMatchObject({
      debateId: "deb_paper",
      answer: "Northpaper",
    });
    expect(app.server.calls.some((c) => c.method === "createDebatePost")).toBe(false);

    await app.user.click(vote.getByRole("button", { name: "Take back my vote" }));
    await waitFor(() => expect(vote.queryByText("You voted: Northpaper") === null).toBe(true));
    expect(app.server.calls.filter((c) => c.method === "voteDebate").at(-1)?.params).toMatchObject({
      answer: null,
    });
  });

  test("an answer edited while the vote is on its way stays in the field", async () => {
    const server = newServer();
    debateOf(server, "deb_logo").speakers.push({ type: "person", id: "usr_ana" });
    const app = await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    const vote = within(await screen.findByRole("group", { name: "The people's vote" }));
    const field = vote.getByRole("textbox", { name: "Your vote" });
    await app.user.type(field, "Round mark");
    const held = server.hold("voteDebate");
    await app.user.click(vote.getByRole("button", { name: "Vote" }));
    await app.user.clear(field);
    await app.user.type(field, "Wordmark");
    held.release();
    expect(await vote.findByText("You voted: Round mark")).toBeDefined();
    expect((field as HTMLInputElement).value).toBe("Wordmark");
  });

  test("the people's tally groups answers by their key, as the server does", async () => {
    const server = newServer();
    debateOf(server, "deb_logo").peopleVotes = [
      { userId: "usr_ana", key: "round mark", answer: "Round mark", at: "2026-11-14T10:00:00.000Z" },
      { userId: "usr_iris", key: "round mark", answer: "round mark", at: "2026-11-14T10:01:00.000Z" },
    ];
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    const vote = within(await screen.findByRole("group", { name: "The people's vote" }));
    expect(vote.getByText("Round mark: 2 of 2")).toBeDefined();
  });

  test("a canceled debate takes no vote", async () => {
    const server = newServer();
    Object.assign(debateOf(server, "deb_paper"), { status: "canceled", phase: null });
    await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Which paper supplier do we keep?" });
    expect(screen.queryByRole("group", { name: "The people's vote" }) === null).toBe(true);
  });
});

describe("a place at the table", () => {
  test("a person who isn't seated sits as the devil's advocate, and the table names their role", async () => {
    const app = await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_jonas" });
    const table = within(await screen.findByRole("list", { name: "At the table" }));
    await chooseOption(app, table.getByRole("combobox", { name: "Your place" }), "Sit as devil's advocate");
    expect(app.server.calls.filter((c) => c.method === "takeDebateRole").at(-1)?.params).toMatchObject({
      debateId: "deb_paper",
      role: "devil",
    });
    const jonas = await waitFor(() => seat("Jonas Lind"));
    expect(jonas.textContent).toContain("Devil's advocate");
  });

  test("a reader who neither sits at the table nor runs it only reads: no place to take, no vote", async () => {
    const server = newServer();
    debateOf(server, "deb_paper").peopleVotes = [
      { userId: "usr_ana", key: "northpaper", answer: "Northpaper", at: "2026-11-14T10:00:00.000Z" },
    ];
    await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_iris", server });
    const vote = within(await screen.findByRole("group", { name: "The people's vote" }));
    expect(vote.getByText(/^Northpaper/)).toBeDefined();
    expect(vote.queryByRole("combobox", { name: "Your vote" }) === null).toBe(true);
    expect(screen.queryByRole("combobox", { name: "Your place" }) === null).toBe(true);
  });

  test("choosing the place one already has sends nothing", async () => {
    const app = await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_ana" });
    await chooseOption(app, await screen.findByRole("combobox", { name: "Your place" }), "Sit as a debater");
    expect(app.server.calls.some((c) => c.method === "takeDebateRole")).toBe(false);
  });

  test("a done debate offers no place", async () => {
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Which logo goes on the new sign?" });
    expect(screen.queryByRole("combobox", { name: "Your place" }) === null).toBe(true);
  });

  test("while the debate is blind an agent's role shows by its letter only", async () => {
    const server = newServer();
    debateOf(server, "deb_paper").roles = [{ pseudonym: "B", role: "devil", speaker: null }];
    await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "At the table" });
    const letter = seat("Participant B");
    expect(letter.textContent).toContain("Devil's advocate");
    expect(seat("Scout").textContent).not.toContain("advocate");
    expect(seat("Ledger").textContent).not.toContain("advocate");
  });
});

describe("the checker's posts", () => {
  test("each checked claim shows its verdict, the participant's letter and the source", async () => {
    const server = newServer();
    const paper = debateOf(server, "deb_paper");
    const check = server.debates.post("pst_check", 0, null, "C", "Two of three claims hold.", null, "check");
    check.meta = {
      role: "checker",
      checks: [
        {
          participant: "A",
          claim: "Northpaper delivers in two days.",
          verdict: "supported",
          source: "Suppliers",
        },
        { participant: "B", claim: "Mill & Co is cheaper by a tenth.", verdict: "refuted", source: "" },
        { participant: "B", claim: "not a check", verdict: "invented" },
      ],
    };
    paper.posts = [...paper.posts, check];
    await renderApp({ path: PAGE("deb_paper"), signedInAs: "usr_ana", server });
    const post = (await screen.findByText("Two of three claims hold.")).closest("article");
    if (post === null) throw new Error("the check post has no article");
    const inside = within(post);
    expect(inside.getByText("Evidence check")).toBeDefined();
    expect(inside.getByText("Supported")).toBeDefined();
    expect(inside.getByText(/Participant A: Northpaper delivers in two days\./)).toBeDefined();
    expect(inside.getByText("Source: Suppliers")).toBeDefined();
    expect(inside.getByText("Refuted")).toBeDefined();
    expect(inside.queryByText(/not a check/) === null).toBe(true);
  });

  test("a sector checker appears in the table and its check post names the sector", async () => {
    const server = newServer();
    new FakeSectors(server);
    const logo = debateOf(server, "deb_logo");
    logo.sectorIds = ["sec_print"];
    logo.speakers = [...logo.speakers, { type: "sector", id: "sec_print" }];
    logo.roles = [{ speaker: { type: "sector", id: "sec_print" }, pseudonym: "C", role: "checker" }];
    const check = {
      ...server.debates.post("pst_sector_check", 0, null, "C", "Sector checked the claims.", null, "check"),
      author: { type: "sector" as const, id: "sec_print" },
    };
    check.meta = {
      role: "checker",
      checks: [
        { participant: "A", claim: "Delivery takes two days.", verdict: "supported", source: "Ops Guide" },
      ],
    };
    logo.posts = [...logo.posts, check];
    await renderApp({ path: PAGE("deb_logo"), signedInAs: "usr_ana", server });
    await screen.findByRole("list", { name: "At the table" });
    expect(seat("Print").textContent).toContain("Checker");
    const post = (await screen.findByText("Sector checked the claims.")).closest("article");
    if (post === null) throw new Error("the sector check post has no article");
    const inside = within(post);
    expect(inside.getByText("Print")).toBeDefined();
    expect(inside.getByText("Evidence check")).toBeDefined();
    expect(inside.getByText("Source: Ops Guide")).toBeDefined();
  });
});
