import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";

describe("BacklinksFooter on wiki pages", () => {
  test("hides cleanly when a page has zero backlinks", async () => {
    await renderApp({ path: `${WIKI}/holidays`, signedInAs: "usr_ana" });
    expect(await screen.findByRole("heading", { level: 1, name: "Holidays" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Backlinks" })).toBeNull();
  });

  test("renders collapsible backlinks counter, expands on click, and navigates to source page", async () => {
    const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_ana" });
    expect(await screen.findByRole("heading", { level: 1, name: "Ink suppliers" })).toBeDefined();

    const region = await screen.findByRole("region", { name: "Backlinks" });
    const toggle = within(region).getByRole("button", { name: "1 backlink" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(region).queryByRole("link", { name: /Press checklist/ })).toBeNull();

    await app.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const link = await within(region).findByRole("link", { name: /Press checklist/ });
    expect(link).toBeDefined();

    await app.user.click(link);
    await waitFor(() => expect(app.address()).toBe(`${WIKI}/press-checklist`));
    expect(await screen.findByRole("heading", { level: 1, name: "Press checklist" })).toBeDefined();
  });

  test("still shows backlinks from page data even if getWikiPagePanel fails", async () => {
    const server = newServer();
    server.force("getWikiPagePanel", { kind: "error", status: 500, code: "internal" }, 50);
    const app = await renderApp({ path: `${WIKI}/ink-suppliers`, signedInAs: "usr_ana", server });
    expect(await screen.findByRole("heading", { level: 1, name: "Ink suppliers" })).toBeDefined();

    const region = await screen.findByRole("region", { name: "Backlinks" });
    await app.user.click(within(region).getByRole("button", { name: "1 backlink" }));
    expect(await within(region).findByRole("link", { name: /Press checklist/ })).toBeDefined();
  });
});
