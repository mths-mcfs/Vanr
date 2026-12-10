// The workspace's search: the query in the address, results in groups by kind with the words marked
// and a link to each, "Show all" for a kind, the operators' help, and the question handed to the
// Principal Agent when nothing is typed or nothing matches.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { excerpt, FIRST, SEARCH_KINDS } from "./Search.tsx";

const PATH = "/workspace/workspace_birchwood/search";
const field = () => screen.getByRole("searchbox", { name: "Search the workspace" });

/** A server whose Drive holds `count` more files that mention "ink". */
function withInkFiles(count: number) {
  const server = newServer();
  const [model] = server.files.files;
  if (model === undefined) throw new Error("the seed has no file");
  for (let n = 1; n <= count; n += 1) {
    server.files.files.push({ ...model, id: `fil_ink_${n}`, title: `Ink sample ${n}`, channelId: null });
  }
  return server;
}

describe("the search", () => {
  test("opens with the field and one sentence, then groups what matches with the words marked", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    expect(await screen.findByText("Find pages, messages, files and rows you can see.")).toBeDefined();
    // The page is named for screen readers, without a visible title.
    expect(screen.getByRole("heading", { level: 1, name: "Search" })).toBeDefined();
    // Nothing typed, nothing to ask yet.
    expect(screen.queryByRole("button", { name: "Ask Scout" })).toBeNull();
    await app.user.type(field(), "notes");
    const files = await screen.findByRole("list", { name: "Files" });
    // A list item per result, its link named by the title alone, whatever the marks inside it.
    const item = within(files)
      .getAllByRole("listitem")
      .find((each) => each.textContent?.includes("field-notes.txt"));
    if (item === undefined) throw new Error("no list item for field-notes.txt");
    const hit = within(item).getByRole("link", { name: "field-notes.txt" });
    expect(hit.getAttribute("href")).toBe("/workspace/workspace_birchwood/files?file=fil_notes");
    expect(hit.textContent).toContain("#design");
    expect(within(hit).getByText("notes", { selector: "mark" })).toBeDefined();
    // A kind with nothing found is not on the page.
    expect(screen.queryByRole("list", { name: "Messages" })).toBeNull();
    expect(app.address()).toBe(`${PATH}?q=notes`);
    expect(document.title).toBe("Search | Birchwood Labs | Vanr");
  });

  test("a result whose title does not match shows the text that did, in place of where it lives", async () => {
    await renderApp({ path: `${PATH}?q=drying`, signedInAs: "usr_ana" });
    const files = await screen.findByRole("list", { name: "Files" });
    const hit = within(files).getByRole("link", { name: "field-notes.txt" });
    expect(hit.textContent).toContain("Ink drying times by paper weight.");
    expect(hit.textContent).not.toContain("#design");
    expect(within(hit).getByText("drying", { selector: "mark" })).toBeDefined();
  });

  test("an excerpt starts a word or so before the match, so it shows in a narrow column", () => {
    expect(excerpt("Ink drying times", "drying")).toBe("Ink drying times");
    expect(excerpt("The press calendar moved twice, and the release now ships in March", "march")).toBe(
      "…now ships in March",
    );
    expect(excerpt("Nothing here", "zebra")).toBeUndefined();
  });

  test("opens with the query in the address, and says when nothing matches", async () => {
    await renderApp({ path: `${PATH}?q=plan`, signedInAs: "usr_ana" });
    expect((field() as HTMLInputElement).value).toBe("plan");
    await screen.findByRole("link", { name: /Release plan/ });
    await renderApp({ path: `${PATH}?q=zebra`, signedInAs: "usr_ana" });
    expect(await screen.findByText("Nothing matches “zebra”.")).toBeDefined();
  });

  test("a group shows its first five, and Show all opens every result of that kind with its own address", async () => {
    const server = withInkFiles(FIRST + 2);
    const app = await renderApp({ path: `${PATH}?q=ink`, signedInAs: "usr_ana", server });
    const files = await screen.findByRole("list", { name: "Files" });
    expect(within(files).getAllByRole("link")).toHaveLength(FIRST);
    await app.user.click(within(files).getByRole("button", { name: "Show all" }));
    expect(app.address()).toBe(`${PATH}?q=ink&kind=file`);
    const all = await screen.findByRole("list", { name: "Files" });
    expect(within(all).getAllByRole("link").length).toBeGreaterThan(FIRST);
    await app.user.click(within(all).getByRole("button", { name: "Show every kind" }));
    expect(app.address()).toBe(`${PATH}?q=ink`);
  });

  test("a group with five or fewer has no Show all", async () => {
    await renderApp({ path: `${PATH}?q=drying`, signedInAs: "usr_ana" });
    const files = await screen.findByRole("list", { name: "Files" });
    expect(within(files).queryByRole("button", { name: "Show all" })).toBeNull();
  });

  test("the operators' help puts an example into the query", async () => {
    const app = await renderApp({ path: `${PATH}?q=ink`, signedInAs: "usr_ana" });
    await app.user.click(screen.getByRole("button", { name: "Search operators" }));
    const help = screen.getByRole("list", { name: "Search operators" });
    await app.user.click(within(help).getByRole("button", { name: /has:link/ }));
    expect((field() as HTMLInputElement).value).toBe("ink has:link");
  });

  test("failed: says so, with a retry that works", async () => {
    const server = newServer();
    // Every kind is asked on its own, each with its retries.
    server.force(
      "getSearch",
      { kind: "error", status: 500, code: "internal" },
      SEARCH_KINDS.length * (1 + QUERY_RETRIES),
    );
    const app = await renderApp({ path: `${PATH}?q=ink`, signedInAs: "usr_ana", server });
    const alert = await within(screen.getByRole("main")).findByRole("alert");
    expect(alert.textContent).toContain("The search did not go through");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Files" });
  });
});

describe("asking the agent", () => {
  test("nothing matches: one action opens the agent's conversation with the same words written", async () => {
    const app = await renderApp({ path: `${PATH}?q=zebra`, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("button", { name: "Ask Scout" }));
    expect(await screen.findByDisplayValue("zebra")).toBeDefined();
    expect(app.address()).toBe("/workspace/workspace_birchwood/agent");
  });

  test("Enter in the field asks the agent what was typed", async () => {
    const app = await renderApp({ path: `${PATH}?q=drying`, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Files" });
    await app.user.type(field(), "{Enter}");
    expect(await screen.findByDisplayValue("drying")).toBeDefined();
    expect(app.address()).toBe("/workspace/workspace_birchwood/agent");
  });
});

describe("the search, past the happy path", () => {
  test("an operator that would pass the length limit leaves the query as it is", async () => {
    const long = "a".repeat(195);
    const app = await renderApp({ path: `${PATH}?q=${long}`, signedInAs: "usr_ana" });
    await app.user.click(screen.getByRole("button", { name: "Search operators" }));
    await app.user.click(screen.getByRole("button", { name: /has:link/ }));
    expect((field() as HTMLInputElement).value).toBe(long);
  });

  test("a kind the page does not know in the address is ignored", async () => {
    await renderApp({ path: `${PATH}?q=drying&kind=nonsense`, signedInAs: "usr_ana" });
    expect(await screen.findByRole("list", { name: "Files" })).toBeDefined();
  });
});

describe("everything at once", () => {
  test("each kind is asked on its own, so one kind never takes every place", async () => {
    const app = await renderApp({ path: `${PATH}?q=ink`, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Files" });
    const asked = app.server.calls.filter((call) => call.method === "getSearch");
    expect(new Set(asked.map((call) => call.params.kinds))).toEqual(new Set(SEARCH_KINDS));
    expect(asked.every((call) => call.params.limit === "30")).toBe(true);
  });
});
