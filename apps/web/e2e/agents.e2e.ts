// The workspace's Principal Agent end to end, against the real server and its runtime with the fake model: its
// settings at `/settings/agent` (where the old team's address leads), new instructions tested in the lab, one of its
// runs turned into a workspace skill, and a new look.
import type { APIRequestContext, Locator } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

/** The workspace's #general. */
async function generalOf(api: APIRequestContext, workspaceId: string) {
  const channels = await api.get(`/api/v1/workspaces/${workspaceId}/channels`);
  expect(channels.ok()).toBe(true);
  const { channels: list } = (await channels.json()) as { channels: { id: string; isGeneral: boolean }[] };
  const general = list.find((channel) => channel.isGeneral);
  if (general === undefined) throw new Error("the workspace has no #general");
  return general.id;
}

test("an owner finds the Principal Agent in the workspace's settings, with no team, harness or archive", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Agent Journey" });
  const member = await seedUser({ joins: { by: owner } });
  const settings = `/workspace/${owner.workspace.id}/settings/agent`;
  await signIn(owner);
  // The old team's address leads to the workspace's one agent.
  await page.goto(`/workspace/${owner.workspace.id}/agents`);
  await expect(page).toHaveURL(new RegExp(`${settings}$`));
  await expect(page.getByRole("main").getByText("@principal")).toBeVisible();
  const tabs = page.getByRole("tablist", { name: t("agents", "profile.tabs") }).getByRole("tab");
  await expect(tabs).toHaveText([
    t("agents", "tab.overview"),
    t("agents", "tab.instructions"),
    t("agents", "tab.lab"),
    t("agents", "tab.memory"),
    t("agents", "tab.model"),
    t("agents", "tab.skills"),
    t("agents", "tab.activity"),
    t("agents", "tab.settings"),
  ]);

  // The model is picked among the key's models: no harness on a runner to switch to.
  await page.getByRole("tab", { name: t("agents", "tab.model") }).click();
  await expect(page).toHaveURL(new RegExp(`${settings}\\?tab=model$`));
  await expect(page.getByRole("combobox", { name: t("agents", "model.field") })).toBeVisible();
  await expect(page.getByRole("tabpanel").getByRole("radio")).toHaveCount(0);

  // Its settings are its own: nothing names another Principal Agent or archives this one.
  await page.getByRole("tab", { name: t("agents", "tab.settings") }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("region")).toHaveCount(1);
  await expect(panel.getByRole("region", { name: t("agents", "settings.title") })).toBeVisible();
  await expect(panel.getByRole("button", { name: t("agents", "settings.save") })).toBeVisible();

  // A member may not manage agents: the section says so instead of its content.
  await signIn(member);
  await page.goto(settings);
  await expect(page.getByText(t("shell", "settings.locked.title"))).toBeVisible();
  await expect(page.getByRole("tablist", { name: t("agents", "profile.tabs") })).toHaveCount(0);
});

test("an owner tests new instructions in the lab with the fake model", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Lab Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/agent?tab=lab`);
  await expect(page.getByText(t("agents", "lab.casesEmpty"))).toBeVisible();
  await page.getByLabel(t("agents", "lab.input")).fill("Say hello to the harbor");
  await page.getByLabel(t("agents", "lab.mustInclude")).fill("hello");
  await page.getByLabel(t("agents", "lab.mustNotInclude")).fill("goodbye");
  await page.getByRole("button", { name: t("agents", "lab.add") }).click();
  const cases = page.getByRole("list", { name: t("agents", "lab.cases") });
  await expect(cases).toContainText("Say hello to the harbor");
  await expect(page.getByText(t("agents", "lab.count", { count: 1, max: 50 }))).toBeVisible();

  await page.getByLabel(t("agents", "lab.candidate")).fill("Greet everyone warmly.");
  await page.getByRole("button", { name: t("agents", "lab.run") }).click();
  // Followed until it ends: the fake model repeats the prompt, so both sides pass.
  await expect(page.getByText(t("agents", "lab.summary", { before: 1, after: 1, cases: 1 }))).toBeVisible({
    timeout: 20_000,
  });
  const results = page.getByRole("region", { name: t("agents", "lab.result") });
  await expect(results.getByRole("region", { name: t("agents", "lab.after") })).toContainText(
    t("agents", "lab.pass"),
  );
});

test("an owner turns the Principal Agent's run into a skill and turns it on for it", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "Skill Journey" });
  const api = await apiAs(owner);
  const workspaceId = owner.workspace.id;
  const general = await generalOf(api, workspaceId);
  const agent = await principalAgent(api, owner, { name: "Shelf Keeper", channelIds: [general] });
  const posted = await api.post(`/api/v1/workspaces/${workspaceId}/channels/${general}/messages`, {
    data: { body: `@${agent.handle} count the shelves`, clientId: `skill-${Date.now()}` },
  });
  expect(posted.ok()).toBe(true);
  // The real runtime answers with the fake model; the run ends on its own.
  await expect
    .poll(
      async () => {
        const answer = await api.get(`/api/v1/workspaces/${workspaceId}/runs?agentId=${agent.id}`);
        const { runs } = (await answer.json()) as { runs: { status: string }[] };
        return runs[0]?.status;
      },
      { timeout: 20_000 },
    )
    .toBe("done");

  await signIn(owner);
  await page.goto(`/workspace/${workspaceId}/settings/agent?tab=activity`);
  const runs = page.getByRole("list", { name: t("agents", "activity.title") });
  await expect(runs.getByRole("listitem").first()).toContainText(t("agents", "run.done"));
  await runs
    .getByRole("button", { name: t("agents", "saveSkill.action") })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: t("agents", "saveSkill.title") });
  await expect(dialog.getByText(t("agents", "saveSkill.testModel"))).toBeVisible();
  const name = dialog.getByLabel(t("agents", "skill.name"));
  await expect(name).not.toHaveValue("");
  await name.fill("Shelf count");
  await dialog.getByRole("button", { name: t("agents", "saveSkill.save") }).click();
  await expect(
    page.getByText(t("agents", "saveSkill.saved", { name: "Shelf count" }), { exact: true }),
  ).toBeVisible();
  await dialog
    .getByRole("button", { name: t("agents", "saveSkill.enable", { name: "Shelf Keeper" }) })
    .click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole("tab", { name: t("agents", "tab.skills") }).click();
  await expect(
    page
      .getByRole("list", { name: t("agents", "agentSkills.title") })
      .getByRole("switch", { name: /Shelf count/ }),
  ).toBeChecked();
  await page.goto(`/workspace/${workspaceId}/skills`);
  await expect(page.getByRole("list", { name: t("shell", "route.skills") })).toContainText("Shelf count");
});

test("an owner gives the Principal Agent a new look, and the same face shows in its settings and its place after a reload", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "Look Journey" });
  const workspaceId = owner.workspace.id;
  const api = await apiAs(owner);
  const agent = await principalAgent(api, owner, { name: "Pier Scout" });
  // Saved the way agents were before bodies existed: colour, eyes and adornment, in this key order.
  const old = await api.patch(`/api/v1/workspaces/${workspaceId}/agents/${agent.id}`, {
    data: { appearance: { adornment: "leaf", eyes: "sleepy", color: "moss" } },
  });
  expect(old.ok()).toBe(true);
  await signIn(owner);
  const settings = `/workspace/${workspaceId}/settings/agent?tab=settings`;
  const option = (part: string, name: string) =>
    page.getByRole("group", { name: part, exact: true }).getByRole("button", { name, exact: true });
  const picked = async (looks: [part: string, name: string][]) => {
    for (const [part, name] of looks)
      await expect(option(part, name)).toHaveAttribute("aria-pressed", "true");
  };
  const unsaved = page.getByText(t("agents", "settings.unsaved"));
  const save = page.getByRole("button", { name: t("agents", "settings.save") });
  const preview = page.getByRole("img", { name: t("agents", "appearance.preview") });
  const draws = async (sigil: Locator, [tone, body, eyes, ink]: [string, string, string, string]) => {
    await expect(sigil).toHaveAttribute("data-tone", tone);
    await expect(sigil).toHaveAttribute("data-body", body);
    await expect(sigil).toHaveAttribute("data-eyes", eyes);
    await expect(sigil).toHaveAttribute("data-ink", ink);
  };
  /** Every id on the page is unique, and each drawing's fills, clips and filters are its own. */
  const ownDefs = async () =>
    expect(
      await page.evaluate(() => {
        const ids = [...document.querySelectorAll("[id]")].map((node) => node.id);
        const faces = [...document.querySelectorAll(".vr-sigil--face svg")];
        const strays = faces.flatMap((face) =>
          [...face.outerHTML.matchAll(/url\(#([^)]+)\)/g)].filter(
            ([, id]) => id === undefined || !face.contains(document.getElementById(id)),
          ),
        );
        return { faces: faces.length > 0, repeated: ids.length - new Set(ids).size, strays: strays.length };
      }),
    ).toEqual({ faces: true, repeated: 0, strays: 0 });

  // The look saved before shows as the options it is drawn as, with nothing waiting to save.
  await page.goto(settings);
  await picked([
    [t("agents", "appearance.color"), t("agents", "appearance.color.lima")],
    [t("agents", "appearance.eyes"), t("agents", "appearance.eyes.sleepy")],
    [t("agents", "appearance.body"), t("agents", "appearance.body.cat")],
    [t("agents", "appearance.ink"), t("agents", "appearance.ink.dark")],
  ]);
  await draws(preview, ["lima", "cat", "sleepy", "dark"]);
  await expect(unsaved).toBeHidden();

  await option(t("agents", "appearance.body"), t("agents", "appearance.body.ghost")).click();
  await option(t("agents", "appearance.color"), t("agents", "appearance.color.lavanda")).click();
  await option(t("agents", "appearance.eyes"), t("agents", "appearance.eyes.bean")).click();
  await expect(unsaved).toBeVisible();
  await save.click();
  // The hint clears only once the saved agent comes back with the same look.
  await expect(unsaved).toBeHidden();

  // The look survives a reload, and the database's key order leaves nothing unsaved.
  await page.reload();
  await draws(preview, ["lavanda", "ghost", "bean", "dark"]);
  await expect(unsaved).toBeHidden();

  // So does an edit of the ink alone.
  await option(t("agents", "appearance.ink"), t("agents", "appearance.ink.light")).click();
  await expect(unsaved).toBeVisible();
  await save.click();
  await expect(unsaved).toBeHidden();
  await page.reload();
  await picked([
    [t("agents", "appearance.color"), t("agents", "appearance.color.lavanda")],
    [t("agents", "appearance.eyes"), t("agents", "appearance.eyes.bean")],
    [t("agents", "appearance.body"), t("agents", "appearance.body.ghost")],
    [t("agents", "appearance.ink"), t("agents", "appearance.ink.light")],
  ]);
  const look: [string, string, string, string] = ["lavanda", "ghost", "bean", "light"];
  await draws(preview, look);
  await expect(unsaved).toBeHidden();
  // The cover above the tabs draws the same face.
  await draws(page.locator(".agent-cover .vr-sigil"), look);
  await ownDefs();

  // The same face at the top of the Principal Agent's own place.
  await page.goto(`/workspace/${workspaceId}/agent`);
  await draws(page.getByRole("main").locator(".chat-agent .vr-sigil"), look);
  await ownDefs();
});
