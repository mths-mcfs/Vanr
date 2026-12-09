// Small pieces more than one journey uses: locators, a second browser, and the sign-up form.
import type { APIRequestContext, Browser, Locator, Page } from "@playwright/test";
import { expect, type Text } from "./fixtures.ts";
import type { RunningServer } from "./server.ts";

export type PrincipalAgent = { id: string; handle: string; name: string };

/**
 * The workspace's own Principal Agent, made with the workspace, through `api` (signed in as someone who manages
 * agents). `name` renames it; `channelIds` puts it in those channels, answering when mentioned. Its @ never changes:
 * write `@${handle}` with the one this returns.
 */
export async function principalAgent(
  api: APIRequestContext,
  user: { workspace: { id: string } },
  setup: { name?: string; channelIds?: string[] } = {},
): Promise<PrincipalAgent> {
  const base = `/api/v1/workspaces/${user.workspace.id}/agents`;
  const found = await api.get(`${base}/principal`);
  expect(found.ok(), `principal agent: HTTP ${found.status()}`).toBe(true);
  let agent = (await found.json()) as PrincipalAgent;
  if (setup.name !== undefined) {
    const patched = await api.patch(`${base}/${agent.id}`, { data: { name: setup.name } });
    expect(patched.ok(), `rename principal agent: HTTP ${patched.status()}`).toBe(true);
    agent = (await patched.json()) as PrincipalAgent;
  }
  if (setup.channelIds !== undefined) {
    const placed = await api.put(`${base}/${agent.id}/channels`, {
      data: { channels: setup.channelIds.map((channelId) => ({ channelId, replyMode: "mention" })) },
    });
    expect(placed.ok(), `principal agent's channels: HTTP ${placed.status()}`).toBe(true);
  }
  return { id: agent.id, handle: agent.handle, name: agent.name };
}

/**
 * A second browser, signed in as the person (through their API client), in the same language as the
 * first. `viewport` sets its size, as for a tablet.
 */
export async function browserOf(
  browser: Browser,
  server: RunningServer,
  api: APIRequestContext,
  locale: string | undefined,
  viewport?: { width: number; height: number },
) {
  const storageState = await api.storageState();
  return browser.newContext({
    baseURL: server.url,
    storageState,
    ...(locale !== undefined && { locale }),
    ...(viewport !== undefined && { viewport }),
  });
}

/** A day of the calendar's open week, by the label the page gives it in the browser's language. */
export function dayRegion(page: Page, locale: string | undefined, at: Date) {
  const label = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(
    at,
  );
  return page.getByRole("region", { name: label, exact: true });
}

export const lane = (page: Page, t: Text, stage: "todo" | "in_progress" | "reviewing") =>
  page.getByRole("region", { name: new RegExp(`^${t("work", `stage.${stage}`)},`) });

export const card = (column: Locator, title: string) =>
  column.getByRole("listitem").filter({ has: column.page().getByRole("link", { name: title }) });

/** Signs a new person up through the form, up to the page that asks them to name a workspace. */
export async function signUpThroughForm(
  page: Page,
  t: Text,
  person: { name: string; email: string; password: string },
) {
  await page.goto("/signup");
  await expect(page.getByRole("heading", { level: 1, name: t("account", "signUp.title") })).toBeVisible();
  await page.getByLabel(t("account", "field.name")).fill(person.name);
  await page.getByLabel(t("account", "field.email")).fill(person.email);
  await page.getByLabel(t("account", "field.password"), { exact: true }).fill(person.password);
  await page.getByRole("button", { name: t("account", "signUp.submit") }).click();
  await expect(page.getByRole("heading", { level: 1, name: t("account", "workspace.title") })).toBeVisible();
}
