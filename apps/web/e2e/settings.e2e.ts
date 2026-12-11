// The workspace settings, end to end: invite someone, change a member's role, set where the files
// go, and what a member who may not change anything sees.
import { expect, test } from "./fixtures.ts";

test("an owner invites several people at once; a repeated address counts once", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Invite Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/members`);
  await page.getByRole("button", { name: t("settings", "members.inviteOpen") }).click();
  const form = page.getByRole("form", { name: t("settings", "members.inviteHeading") });
  const stamp = Date.now().toString(36);
  const pia = `pia-${stamp}@people.example`;
  const rui = `rui-${stamp}@people.example`;
  await form.getByLabel(t("settings", "members.emails")).fill(`${pia}, ${rui}; ${pia.toUpperCase()}`);
  await form.getByRole("combobox", { name: t("settings", "members.role") }).click();
  await page.getByRole("option", { name: t("settings", "role.admin") }).click();
  await page.getByRole("button", { name: t("settings", "members.invite", { count: 2 }) }).click();

  const results = page.getByRole("list", { name: t("settings", "members.results"), exact: true });
  await expect(results.getByRole("listitem")).toHaveCount(2);
  await expect(results.getByText(t("settings", "members.result.invited", { email: pia }))).toBeVisible();
  await expect(results.getByText(t("settings", "members.result.invited", { email: rui }))).toBeVisible();
  await expect(results.getByText(/\/invite\//)).toHaveCount(2);
  await page.getByRole("button", { name: t("common", "action.cancel") }).click();
  const pending = page.getByRole("list", { name: t("settings", "members.pending") });
  await expect(pending.getByRole("listitem").filter({ hasText: pia })).toContainText(
    t("settings", "role.admin"),
  );

  // Still open after a reload: the server has them.
  await page.reload();
  await expect(pending.getByRole("listitem").filter({ hasText: rui })).toBeVisible();
});

test("an owner changes a member's role, and it holds after a reload", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Role Journey" });
  const member = await seedUser({ joins: { by: owner } });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/members`);
  const row = page
    .getByRole("list", { name: t("settings", "members.list") })
    .getByRole("listitem")
    .filter({ hasText: member.name });
  await expect(row).toContainText(t("settings", "role.member"));
  await row.getByRole("button").click();
  const role = page.getByRole("combobox", {
    name: t("settings", "members.changeRole", { name: member.name }),
  });
  await expect(role).toHaveText(t("settings", "role.member"));
  await role.click();
  await page.getByRole("option", { name: t("settings", "role.admin") }).click();
  await expect(
    page.getByText(
      t("settings", "members.roleChanged", { name: member.name, role: t("settings", "role.admin") }),
      { exact: true },
    ),
  ).toBeVisible();
  await page.reload();
  await expect(row).toContainText(t("settings", "role.admin"));
});

test("the sections are listed once, in the shell's column, and the content has no list of its own", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Sections Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/general`);
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: t("shell", "settings.general"), exact: true })).toBeVisible();
  await expect(page.locator("main nav")).toHaveCount(0);

  const sidebar = page.getByRole("complementary", { name: t("shell", "sidebar.label") });
  await sidebar.locator('a[href$="/settings/agent"]').click();
  await expect(main.getByRole("region", { name: t("shell", "settings.agent"), exact: true })).toBeVisible();
  await expect(page.locator("main nav")).toHaveCount(0);
});

test("a member reads the settings but changes nothing, and Storage is closed to them", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Read Only Journey" });
  const member = await seedUser({ joins: { by: owner } });
  await signIn(member);
  const base = `/workspace/${owner.workspace.id}/settings`;

  await page.goto(`${base}/general`);
  await expect(page.getByRole("heading", { name: owner.workspace.name, exact: true })).toBeVisible();
  await expect(page.getByText(t("settings", "general.readOnly"))).toBeVisible();
  await expect(
    page.getByRole("button", { name: new RegExp(`^${t("settings", "general.timezone")}`) }),
  ).toHaveCount(0);
  const sidebar = page.getByRole("complementary", { name: t("shell", "sidebar.label") });
  await expect(sidebar.getByRole("link", { name: t("shell", "settings.general") })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: t("shell", "settings.storage") })).toHaveCount(0);

  await page.goto(`${base}/storage`);
  await expect(page.getByText(t("shell", "settings.locked.title"))).toBeVisible();
  await expect(page.getByRole("radiogroup")).toHaveCount(0);

  await page.goto(`${base}/members`);
  const people = page.getByRole("list", { name: t("settings", "members.list") });
  await expect(people.getByRole("listitem").filter({ hasText: owner.name })).toContainText(
    t("settings", "role.owner"),
  );
  await expect(page.getByRole("button", { name: t("settings", "members.inviteOpen") })).toHaveCount(0);
  await expect(people.getByRole("button")).toHaveCount(0);

  // The server refuses what the screen does not offer.
  const refused = await page.request.patch(`/api/v1/workspaces/${owner.workspace.id}/settings`, {
    data: { name: "Taken over" },
  });
  expect(refused.status()).toBe(403);
});

test("an owner sets the storage destination to a bucket, tests it and saves it", async ({
  page,
  t,
  seedUser,
  signIn,
  bucket,
}) => {
  const owner = await seedUser({ workspace: "Storage Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/storage`);
  const where = page.getByRole("button", { name: new RegExp(`^${t("settings", "storage.where")}`) });
  await expect(where).toContainText(t("settings", "storage.kind.builtin"));
  await where.click();
  await expect(page.getByRole("radio", { name: t("settings", "storage.kind.builtin") })).toBeChecked();
  await page.getByRole("radio", { name: t("settings", "storage.kind.s3") }).check();
  await page.getByLabel(t("settings", "storage.s3.endpoint"), { exact: true }).fill(bucket.endpoint);
  await page.getByLabel(t("settings", "storage.s3.region"), { exact: true }).fill("auto");
  await page.getByLabel(t("settings", "storage.s3.bucket"), { exact: true }).fill(bucket.name);
  await page.getByLabel(t("settings", "storage.s3.accessKeyId"), { exact: true }).fill("journeykeyid0001");
  await page
    .getByLabel(t("settings", "storage.s3.secretAccessKey"), { exact: true })
    .fill("journeysecret0002");
  await page.getByRole("checkbox", { name: t("settings", "storage.s3.pathAddressing") }).check();

  await page.getByRole("button", { name: t("settings", "storage.check.run") }).click();
  await expect(page.getByText(t("settings", "storage.check.passed"))).toBeVisible();
  const steps = page.getByRole("list", { name: t("settings", "storage.check.steps") });
  await expect(steps.getByRole("listitem")).toHaveCount(4);

  await page.getByRole("button", { name: t("settings", "action.save") }).click();
  await expect(page.getByText(t("settings", "storage.savedBucket"), { exact: true })).toBeVisible();

  await page.reload();
  await expect(where).toContainText(t("settings", "storage.kind.s3Short"));
  await expect(page.getByText(bucket.name, { exact: true })).toBeVisible();
  await expect(page.getByText(/0001/)).toBeVisible();
  await expect(page.getByRole("heading", { name: t("settings", "storage.copyTitle") })).toBeVisible();
});

test("Personalize toggles Liquid glass live and keeps the choice after reload", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const owner = await seedUser({ workspace: "Glass Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/settings/general`);

  const openPersonalize = async () => {
    await page.getByRole("button", { name: t("shell", "settings.appearance") }).click();
    return page.getByRole("dialog", { name: t("shell", "look.title") });
  };

  const look = await openPersonalize();
  const glassSwitch = look.getByRole("switch", { name: t("shell", "look.glass") });
  await expect(glassSwitch).toBeChecked();
  await expect(page.locator("html")).not.toHaveAttribute("data-glass");
  await expect.poll(() => page.locator("[data-glass-ready]").count()).toBeGreaterThan(0);

  await glassSwitch.click();
  await expect(glassSwitch).not.toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-glass", "off");
  await expect(page.locator("[data-glass-ready]")).toHaveCount(0);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-glass", "off");
  await expect(page.locator("[data-glass-ready]")).toHaveCount(0);

  const reopened = await openPersonalize();
  const reopenedSwitch = reopened.getByRole("switch", { name: t("shell", "look.glass") });
  await expect(reopenedSwitch).not.toBeChecked();

  await reopenedSwitch.click();
  await expect(reopenedSwitch).toBeChecked();
  await expect(page.locator("html")).not.toHaveAttribute("data-glass");
  await expect.poll(() => page.locator("[data-glass-ready]").count()).toBeGreaterThan(0);
});
