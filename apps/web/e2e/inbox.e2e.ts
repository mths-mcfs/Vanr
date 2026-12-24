// The inbox end to end: a real mention reaches the person, who reads it and snoozes (mutes) it, and
// a channel muted in the preferences stays muted.
import type { APIRequestContext } from "@playwright/test";
import { expect, type SeededMember, test } from "./fixtures.ts";

/** The workspace's #general channel, as the person sees it. */
async function generalOf(api: APIRequestContext, workspaceId: string): Promise<string> {
  const answer = await api.get(`/api/v1/workspaces/${workspaceId}/channels`);
  expect(answer.ok()).toBe(true);
  const { channels } = (await answer.json()) as { channels: { id: string; isGeneral: boolean }[] };
  const general = channels.find((channel) => channel.isGeneral);
  if (general === undefined) throw new Error("no #general");
  return general.id;
}

/** The handle others type to mention this person here. */
async function handleOf(api: APIRequestContext, person: SeededMember): Promise<string> {
  const answer = await api.get(`/api/v1/workspaces/${person.workspace.id}/members`);
  expect(answer.ok()).toBe(true);
  const { members } = (await answer.json()) as { members: { email: string; handle: string }[] };
  const found = members.find((member) => member.email === person.email);
  if (found === undefined) throw new Error("not a member");
  return found.handle;
}

test("a mention arrives in the inbox; opening it reads it and snoozing it mutes it", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "Inbox Journey" });
  const colleague = await seedUser({ joins: { by: owner } });
  const api = await apiAs(colleague);
  const general = await generalOf(api, owner.workspace.id);
  const posted = await api.post(`/api/v1/workspaces/${owner.workspace.id}/channels/${general}/messages`, {
    data: { body: `@${await handleOf(api, owner)} the proofs are ready`, clientId: `journey-${Date.now()}` },
  });
  expect(posted.ok()).toBe(true);

  await signIn(owner);
  const inbox = `/workspace/${owner.workspace.id}/notifications`;
  await page.goto(inbox);
  const headline = t("inbox", "kind.mention", { who: colleague.name });
  const unread = page.getByRole("link", { name: `${t("inbox", "unreadMark")} ${headline}` });
  await expect(unread).toBeVisible();
  // Where it happened sits beside what happened.
  await expect(page.getByRole("listitem").filter({ has: unread })).toContainText("#general");

  // Opening it goes to the channel and marks it read.
  await unread.click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${owner.workspace.id}/channel/${general}$`));
  await page.goto(inbox);
  const read = page.getByRole("link", { name: headline });
  await expect(read).toBeVisible();
  await expect(page.getByRole("link", { name: `${t("inbox", "unreadMark")} ${headline}` })).toHaveCount(0);

  // Snoozing, from the notice's own menu, hides it until then.
  const row = page.getByRole("listitem").filter({ has: read });
  await row.getByRole("button", { name: t("inbox", "noticeMenu") }).click();
  await page.getByRole("menuitem", { name: t("inbox", "snoozeFor.hour") }).click();
  await expect(read).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("switch", { name: t("inbox", "onlyUnread") })).toBeVisible();
  await expect(read).toHaveCount(0);
});

test("a channel muted in the preferences stays muted", async ({ page, t, seedUser, signIn }) => {
  const owner = await seedUser({ workspace: "Mute Journey" });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/notifications/settings`);
  await page.getByRole("combobox", { name: t("inbox", "prefs.mute") }).click();
  await page.getByRole("option", { name: "#general" }).click();
  await page.getByRole("button", { name: t("inbox", "prefs.save") }).click();
  await expect(page.getByText(t("inbox", "prefs.saved"), { exact: true })).toBeVisible();

  await page.reload();
  const muted = page.getByRole("list", { name: t("inbox", "prefs.muted") });
  await expect(muted.getByText("#general")).toBeVisible();
  await expect(
    page.getByRole("button", { name: t("inbox", "prefs.unmute", { channel: "#general" }) }),
  ).toBeVisible();
});

test("manifest, service worker, and push notification preferences are served and wired", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "PWA Push Journey" });
  const settingsPath = `/api/v1/workspaces/${owner.workspace.id}/notifications/settings`;
  const ownerApi = await apiAs(owner);
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/notifications/settings`);

  const manifestHref = await page.locator('head link[rel="manifest"]').getAttribute("href");
  expect(manifestHref).toBe("/manifest.webmanifest");

  const manifestRes = await page.request.get("/manifest.webmanifest");
  expect(manifestRes.status()).toBe(200);
  const manifest = (await manifestRes.json()) as {
    name?: string;
    short_name?: string;
    start_url?: string;
    display?: string;
    icons?: { src: string; sizes?: string; type?: string }[];
  };
  expect(manifest.name).toBe("Vanr");
  expect(manifest.short_name).toBe("Vanr");
  expect(manifest.start_url).toBe("/");
  expect(manifest.display).toBe("standalone");
  expect((manifest.icons ?? []).length).toBeGreaterThan(0);

  for (const iconSrc of new Set((manifest.icons ?? []).map((icon) => icon.src))) {
    const iconRes = await page.request.get(iconSrc);
    expect(iconRes.status(), `icon ${iconSrc}`).toBe(200);
    expect(iconRes.headers()["content-type"]).toMatch(/^image\//);
  }

  const swRes = await page.request.get("/sw.js");
  expect(swRes.status()).toBe(200);
  const swText = await swRes.text();
  expect(swText).toContain('addEventListener("push"');
  expect(swText).toContain('addEventListener("notificationclick"');

  const pushSwitch = page.getByRole("switch", { name: t("inbox", "prefs.push") });
  await expect(pushSwitch).toBeChecked();

  // Turn off a per-kind push toggle, save, and verify it persists after reload.
  await page.getByRole("link", { name: new RegExp(t("inbox", "prefs.kinds")) }).click();
  const firstKindPush = page.getByRole("switch", { name: t("inbox", "prefs.byPush") }).first();
  await expect(firstKindPush).toBeChecked();
  await firstKindPush.click();
  await expect(firstKindPush).not.toBeChecked();
  await page.getByRole("button", { name: t("inbox", "prefs.save") }).click();
  await expect(page.getByText(t("inbox", "prefs.saved"), { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("switch", { name: t("inbox", "prefs.byPush") }).first()).not.toBeChecked();

  // Return to the main settings view, turn off global push, save, and confirm UI + API persistence.
  await page.getByRole("link", { name: t("inbox", "prefs.back") }).click();
  await expect(pushSwitch).toBeChecked();
  await pushSwitch.click();
  await expect(pushSwitch).not.toBeChecked();
  await page.getByRole("button", { name: t("inbox", "prefs.save") }).click();
  await expect(page.getByText(t("inbox", "prefs.saved"), { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("switch", { name: t("inbox", "prefs.push") })).not.toBeChecked();

  const savedRes = await ownerApi.get(settingsPath);
  expect(savedRes.ok()).toBe(true);
  const saved = (await savedRes.json()) as {
    push: boolean;
    kinds: Record<string, { push?: boolean }>;
  };
  expect(saved.push).toBe(false);
  expect(Object.values(saved.kinds).some((entry) => entry.push === false)).toBe(true);
});
