import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/skills";
const skill = (id: string) => `${PATH}?skill=${id}`;
const list = () => screen.getByRole("list", { name: "Skills" });
const names = () =>
  within(list())
    .getAllByRole("link")
    .map((link) => link.textContent);

type App = Awaited<ReturnType<typeof renderApp>>;
const scoutHas = (app: App, skillId: string) => {
  const scout = app.server.agents.find((agent) => agent.id === "agt_scout");
  if (scout === undefined) throw new Error("the seed has no Scout");
  return app.server.agentWork.extra(scout).skills.get(skillId) ?? false;
};

describe("the workspace's skills", () => {
  test("a row per skill: its name, what it lets the agent do, and whether the agent has it", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: "Skills" });
    expect(names()).toEqual(["Release notes", "Invoice check"]);
    const [, invoices] = within(list()).getAllByRole("listitem");
    expect(invoices?.textContent).toContain("Match invoices against orders.");
    // A member sees whether the agent has it, without changing it.
    const toggle = within(list()).getByRole("switch", { name: "Invoice check" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Add a skill" }) === null).toBe(true);
  });

  test("whoever edits the agent turns a skill on from its row", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Skills" });
    await app.user.click(within(list()).getByRole("switch", { name: "Release notes" }));
    expect(await screen.findByText("Scout can use Release notes")).toBeDefined();
    expect(scoutHas(app, "skl_release")).toBe(true);
    await waitFor(() =>
      expect(within(list()).getByRole("switch", { name: "Release notes" }).getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
  });

  test("a long catalog shows a few, and all of them with a search", async () => {
    const server = newServer();
    const [first] = server.agentWork.skills;
    if (first === undefined) throw new Error("the seed has no skills");
    for (let n = 1; n <= 6; n += 1) {
      server.agentWork.skills.push({
        ...structuredClone(first),
        id: `skl_extra_${n}`,
        name: `Extra ${n}`,
        description: n === 4 ? "Folds the brochures" : "Something else",
      });
    }
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    await screen.findByRole("list", { name: "Skills" });
    expect(names()).toHaveLength(6);
    await app.user.click(screen.getByRole("button", { name: "Show all 8" }));
    expect(names()).toHaveLength(8);
    await app.user.type(screen.getByLabelText("Find a skill"), "brochures");
    expect(names()).toEqual(["Extra 4"]);
    await app.user.clear(screen.getByLabelText("Find a skill"));
    await app.user.type(screen.getByLabelText("Find a skill"), "zebra");
    expect(screen.getByText("Nothing in the catalog matches “zebra”.")).toBeDefined();
  });

  test("a skill opens with where it came from and its instructions, and has an address", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris" });
    await app.user.click(
      await within(await screen.findByRole("list", { name: "Skills" })).findByRole("link", {
        name: "Invoice check",
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Invoice check" });
    expect(app.address()).toBe(skill("skl_invoices"));
    expect(screen.getByText(/^https:\/\/github.com\/birchwood/)).toBeDefined();
    expect(screen.getByText("v1")).toBeDefined();
    expect(await screen.findByText(/^# Invoice check/)).toBeDefined();
    expect(screen.getByRole("switch", { name: "In use" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Download SKILL.md" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Import again" }) === null).toBe(true);
    await app.user.keyboard("{Escape}");
    // Only whoever manages agents edits or deletes it.
    expect(screen.queryByRole("button", { name: "Edit" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Delete this skill" }) === null).toBe(true);
    await app.user.click(screen.getByRole("link", { name: "Back to skills" }));
    await screen.findByRole("list", { name: "Skills" });
  });

  test("an admin writes a skill and lands on it", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    await app.user.click(await screen.findByRole("button", { name: "Add a skill" }));
    const form = await screen.findByRole("form", { name: "Write a skill" });
    const save = within(form).getByRole("button", { name: "Save" });
    await app.user.type(within(form).getByLabelText("Name"), "-bad");
    expect(within(form).getByText(/Use letters, numbers, spaces/)).toBeDefined();
    await app.user.clear(within(form).getByLabelText("Name"));
    await app.user.type(within(form).getByLabelText("Name"), "Stock count");
    await app.user.type(within(form).getByLabelText("Description"), "Counts the paper");
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.type(within(form).getByLabelText("Instructions"), "Count every shelf.");
    await app.user.click(save);
    expect(await screen.findByText("Stock count was saved")).toBeDefined();
    await screen.findByRole("heading", { level: 1, name: "Stock count" });
    expect(await screen.findByText("Count every shelf.")).toBeDefined();
    expect(app.server.agentWork.skills.some((each) => each.name === "Stock count")).toBe(true);
  });

  test("an admin imports one from GitHub; a bad address says why", async () => {
    const app = await renderApp({ path: `${PATH}?edit=new`, signedInAs: "usr_jonas" });
    const form = await screen.findByRole("form", { name: "Or import one from GitHub" });
    await app.user.type(within(form).getByLabelText("GitHub address"), "https://example.com/x");
    await app.user.click(within(form).getByRole("button", { name: "Import" }));
    expect((await within(form).findByRole("alert")).textContent).toContain("Use a GitHub address");
    await app.user.clear(within(form).getByLabelText("GitHub address"));
    await app.user.type(
      within(form).getByLabelText("GitHub address"),
      "https://github.com/acme/skills/folding",
    );
    await app.user.click(within(form).getByRole("button", { name: "Import" }));
    expect(await screen.findByText("folding was imported")).toBeDefined();
    await screen.findByRole("heading", { level: 1, name: "folding" });
  });

  test("editing an imported skill warns where it came from and lists its files", async () => {
    const app = await renderApp({ path: skill("skl_invoices"), signedInAs: "usr_jonas" });
    await app.user.click(await screen.findByRole("button", { name: "Edit" }));
    const form = await screen.findByRole("form", { name: "Edit skill" });
    expect(screen.getByText(/Imported from https:\/\/github.com\/birchwood/)).toBeDefined();
    expect(screen.getByRole("list", { name: "Files" }).textContent).toContain("SKILL.md");
    await app.user.clear(within(form).getByLabelText("Description"));
    await app.user.type(within(form).getByLabelText("Description"), "Match every invoice.");
    await app.user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Invoice check was saved")).toBeDefined();
    await waitFor(() => expect(screen.getByText("Match every invoice.")).toBeDefined());
    expect(screen.getByText("v2")).toBeDefined();
    expect(app.address()).toBe(skill("skl_invoices"));
  });

  test("an admin deletes a skill after confirming and goes back to the list", async () => {
    const app = await renderApp({ path: skill("skl_release"), signedInAs: "usr_jonas" });
    await app.user.click(await screen.findByRole("button", { name: "Delete this skill" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete Release notes?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Release notes was deleted")).toBeDefined();
    await waitFor(() => expect(names()).toEqual(["Invoice check"]));
  });

  test("a skill that is not there says so", async () => {
    await renderApp({ path: skill("skl_gone"), signedInAs: "usr_iris" });
    expect(await screen.findByText("No such skill")).toBeDefined();
  });

  test("an editor opened in one workspace does not follow the person to another", async () => {
    // Ana manages agents in Birchwood but is only a member of Night Shift.
    const app = await renderApp({ path: `${PATH}?edit=new`, signedInAs: "usr_ana" });
    await screen.findByRole("form", { name: "Write a skill" });
    await act(() => app.runtime.router.navigate({ to: "/workspace/workspace_nightshift/skills" }));
    expect(await screen.findByText("No skills yet")).toBeDefined();
    expect(screen.queryByRole("form") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Add a skill" }) === null).toBe(true);
  });

  test("failed: what could not be loaded, and a retry that works", async () => {
    const server = newServer();
    server.force("listSkills", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const alert = await within(screen.getByRole("main")).findByRole("alert");
    expect(alert.textContent).toContain("The skills could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Skills" });
  });

  test("empty: what belongs here, with the way to add one for an admin", async () => {
    const server = newServer();
    server.agentWork.skills = [];
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("No skills yet")).toBeDefined();
    expect(screen.getByRole("button", { name: "Add a skill" })).toBeDefined();
  });
});
