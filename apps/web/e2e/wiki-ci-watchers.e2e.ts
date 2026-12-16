// The wiki's CI and its watchers, in the project's language. A draft is written as freely as any page; making
// it official runs the promotion check, which names the official page it contradicts, and the owner promotes it
// with an exception. A premise of an official page, watched against a Base, is challenged when a row of that
// Base breaks it, queuing a `premise_challenged` item in Decisions that the owner resolves in the browser.
//
// These journeys run on a server of their own (wiki-ci-boot.ts): the same server as the other journeys, with
// a deterministic embedder and a scripted model that judges the two pages of each check, so the contradiction
// is found the same way on every run and without a key.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIRequestContext } from "@playwright/test";
import { test as base, expect, type SeededMember } from "./fixtures.ts";
import type { RunningServer } from "./server.ts";

const BOOT = join(import.meta.dirname, "wiki-ci-boot.ts");
const BOOT_MS = 60_000;
const STOP_MS = 10_000;

/** Boots wiki-ci-boot.ts in a temporary folder; its log goes to `logPath`. */
async function startWikiCiServer(webDist: string, logPath: string): Promise<RunningServer> {
  const dir = await mkdtemp(join(tmpdir(), "vanr-e2e-wiki-ci-"));
  const log = createWriteStream(logPath);
  // stdin stays open while this worker lives: the child stops its server when it closes.
  const child = spawn("bun", [BOOT], {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, WEB_DIST: webDist, WIKI_CI_SCRATCH_DIR: dir },
  });
  child.stderr?.pipe(log, { end: false });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
      await exited;
      clearTimeout(timer);
    }
    log.end();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the server did not start in ${BOOT_MS} ms`)), BOOT_MS);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`the server exited before it started (${code ?? signal})`));
      });
      let text = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        const line = text.split("\n").find((each) => each.startsWith('{"url":'));
        if (line === undefined) return;
        clearTimeout(timer);
        resolve((JSON.parse(line) as { url: string }).url);
      });
    });
    return { url, dir, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const test = base.extend<object, { server: RunningServer }>({
  server: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use, workerInfo) => {
      const webDist = process.env.VANR_E2E_WEB_DIST;
      if (webDist === undefined)
        throw new Error("VANR_E2E_WEB_DIST is not set: run through playwright.config.ts");
      const server = await startWikiCiServer(
        webDist,
        join(
          workerInfo.project.outputDir,
          `wiki-ci-server-${workerInfo.project.name}-${workerInfo.workerIndex}.log`,
        ),
      );
      await use(server);
      await server.stop();
    },
    { scope: "worker", timeout: 90_000 },
  ],
});

async function ok<T>(answer: Awaited<ReturnType<APIRequestContext["post"]>>, what: string): Promise<T> {
  if (!answer.ok()) throw new Error(`${what}: HTTP ${answer.status()} ${await answer.text()}`);
  return (await answer.json()) as T;
}

/** A policy page made through the API, as a draft. */
async function createPolicy(api: APIRequestContext, owner: SeededMember, title: string, body: string) {
  const created = await api.post(`/api/v1/workspaces/${owner.workspace.id}/wiki/pages`, {
    data: { title, body, docKind: "policy" },
  });
  return ok<{ slug: string; version: number }>(created, "create page");
}

const OFFICIAL_TITLE = "Discount policy";
const OFFICIAL_BODY = "The maximum discount is 10% on any order.";
const DRAFT_TITLE = "Seasonal sale";

test("promote a policy that contradicts an official one: the draft saves freely, the check names the official page, and the owner promotes with an exception", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(60_000);
  const owner = await seedUser({ workspace: "Corner Bookshop" });
  const api = await apiAs(owner);
  const official = await createPolicy(api, owner, OFFICIAL_TITLE, OFFICIAL_BODY);
  const draft = await createPolicy(api, owner, DRAFT_TITLE, "The seasonal sale keeps the usual discount.");
  await signIn(owner);

  const governance = page.getByRole("region", { name: t("wiki", "governance.label") });
  const status = (state: "draft" | "official") =>
    governance.getByRole("note").filter({ hasText: t("wiki", `governance.status.${state}`) });
  const drawerOf = (title: string) =>
    page.getByRole("dialog", { name: t("wiki", "promotion.title", { title }) });

  // The first policy has nothing official to meet: the check clears it and it becomes official.
  // Where a page stands is in its drawer.
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${official.slug}?about=page`);
  await expect(status("draft")).toBeVisible();
  await governance.getByRole("button", { name: t("wiki", "governance.promote") }).click();
  const first = drawerOf(OFFICIAL_TITLE);
  await expect(first.getByText(t("wiki", "promotion.clear"))).toBeVisible();
  await first.getByRole("button", { name: t("wiki", "promotion.confirm") }).click();
  await expect(first).toBeHidden();
  await expect(status("official")).toBeVisible();

  // The draft takes a change that contradicts the official page and publishes it with the panel open.
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${draft.slug}?mode=edit&about=page`);
  await expect(status("draft")).toBeVisible();
  const aboutPanel = page.getByRole("dialog", { name: t("wiki", "side.label") });
  const editor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title: DRAFT_TITLE }) });
  // The page shows a read-only copy until its live document is ready: keys typed before then are lost.
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Loyal customers get a discount of up to 25%.");
  await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.unpublished") })).toBeVisible();
  const publishButton = page.getByRole("button", { name: t("wiki", "draft.publish") });
  const [publishBox, panelBox] = [await publishButton.boundingBox(), await aboutPanel.boundingBox()];
  if (publishBox === null || panelBox === null) throw new Error("publish button or panel is not on screen");
  expect(publishBox.x + publishBox.width).toBeLessThanOrEqual(panelBox.x);
  await publishButton.click();
  await expect(
    page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 2 }) }),
  ).toBeVisible();
  await expect(status("draft")).toBeVisible();

  // Making it official runs the check, which names the official page it contradicts and blocks the promotion.
  await governance.getByRole("button", { name: t("wiki", "governance.promote") }).click();
  const drawer = drawerOf(DRAFT_TITLE);
  const conflicts = drawer.getByRole("region", { name: t("wiki", "promotion.contradictions") });
  await expect(conflicts.getByText(t("wiki", "promotion.contradictionsCount", { count: 1 }))).toBeVisible();
  await expect(conflicts.getByRole("link", { name: OFFICIAL_TITLE })).toBeVisible();
  await expect(conflicts.getByText(`${DRAFT_TITLE} allows a discount of up to 25%`)).toBeVisible();
  await expect(drawer.getByRole("button", { name: t("wiki", "promotion.confirm") })).toHaveCount(0);

  // The owner makes it official anyway, with the reason the page's history keeps.
  await drawer.getByRole("radio", { name: t("wiki", "promotion.override") }).click();
  const promote = drawer.getByRole("button", { name: t("wiki", "promotion.confirmOverride") });
  await expect(promote).toBeDisabled();
  await drawer
    .getByLabel(t("wiki", "promotion.reason"))
    .fill("The loyalty campaign runs until the end of the month.");
  await promote.click();
  await expect(drawer).toBeHidden();
  await expect(
    page.getByText(t("wiki", "promotion.promotedException", { title: DRAFT_TITLE }), { exact: true }),
  ).toBeVisible();
  await expect(status("official")).toBeVisible();
  await page.reload();
  await expect(status("official")).toBeVisible();
});

test("a Base row that breaks a watched premise challenges the official page and queues a decision", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(90_000);
  const owner = await seedUser({ workspace: "Corner Bookshop" });
  const api = await apiAs(owner);
  const ws = `/api/v1/workspaces/${owner.workspace.id}`;
  const policy = await createPolicy(api, owner, OFFICIAL_TITLE, OFFICIAL_BODY);
  const promoted = await ok<{ outcome: string }>(
    await api.post(`${ws}/wiki/pages/${policy.slug}/promote`, { data: { parentVersion: policy.version } }),
    "promote",
  );
  expect(promoted.outcome).toBe("promoted");
  const promotions = await ok<{ id: string }>(
    await api.post(`${ws}/bases/import`, {
      data: { title: "Promotions", csv: "Name,Discount\nSpring promo,8" },
    }),
    "import base",
  );

  // The owner watches the policy's premise on the page: the largest discount in Promotions stays at 10 or under.
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${policy.slug}?about=watchers`);
  const watched = page.getByRole("region", { name: t("wiki", "watchers.title") });
  await expect(watched.getByText(t("wiki", "watchers.none"))).toBeVisible();
  await watched.getByRole("button", { name: t("wiki", "watchers.add") }).click();
  const form = page.getByRole("dialog", { name: t("wiki", "watchers.newTitle") });
  const pick = async (field: string, option: string) => {
    await form.getByRole("combobox", { name: field }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  const name = "Discounts stay within the policy";
  await form.getByLabel(t("wiki", "watchers.name")).fill(name);
  await pick(t("wiki", "watchers.base"), "Promotions");
  await pick(t("wiki", "watchers.agg"), t("wiki", "watchers.agg.max"));
  await pick(t("wiki", "watchers.prop"), "Discount");
  await pick(t("wiki", "watchers.assert"), t("wiki", "watchers.op.lte"));
  await form.getByLabel(t("wiki", "watchers.threshold")).fill("10");
  await form.getByRole("button", { name: t("wiki", "watchers.create") }).click();
  await expect(form).toBeHidden();

  const watcher = watched.getByRole("listitem", { name });
  await watcher.getByRole("button", { name: t("wiki", "watchers.checkOne", { name }) }).click();
  await expect(watcher.getByRole("status")).toHaveText(t("wiki", "watchers.holding", { value: "8" }));

  // Someone raises the promotion's discount in the Base: the watcher sees the premise break.
  const base = await ok<{ tables: { id: string; defs: { id: string; name: string }[] }[] }>(
    await api.get(`${ws}/bases/${promotions.id}`),
    "read base",
  );
  const table = base.tables[0];
  const discount = table?.defs.find((def) => def.name === "Discount");
  if (table === undefined || discount === undefined) throw new Error("the Base has no Discount column");
  const rows = await ok<{ rows: { id: string }[] }>(
    await api.post(`${ws}/bases/${promotions.id}/tables/${table.id}/query`, { data: {} }),
    "query rows",
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error("the Base has no row");
  await ok(
    await api.patch(`${ws}/bases/${promotions.id}/rows/${row.id}`, {
      data: { props: { [discount.id]: 30 } },
    }),
    "update row",
  );

  await expect(watcher.getByText(t("wiki", "watchers.fired", { count: 1 }), { exact: false })).toBeVisible();
  await watcher.getByRole("button", { name: t("wiki", "watchers.checkOne", { name }) }).click();
  await expect(watcher.getByRole("status")).toHaveText(t("wiki", "watchers.challenged", { value: "30" }));

  // The broken premise queued a `premise_challenged` item in Decisions: the owner opens and resolves it.
  await page.goto(`/workspace/${owner.workspace.id}/decisions`);
  await expect(page.getByRole("link", { name })).toBeVisible();
  await page.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(page.getByText(t("decisions", "kind.premise_challenged"))).toBeVisible();
  await expect(page.getByText(t("decisions", "premise.title"))).toBeVisible();
  await expect(page.getByText(/= 30 \(expected <= 10\)/)).toBeVisible();

  const answer = page.getByRole("group", { name: t("decisions", "answer.title") });
  await answer
    .getByRole("textbox", { name: t("decisions", "answer.note") })
    .fill("Spring promo exceeded the 10% cap; bring it back within policy.");
  await answer.getByRole("button", { name: t("decisions", "act.update_page"), exact: true }).click();
  const outcome = page.getByRole("group", { name: t("decisions", "outcome.title") });
  await expect(outcome.getByText(t("decisions", "preset.update_page"))).toBeVisible();
  await expect(
    page.getByRole("main").getByText(t("decisions", "status.resolved"), { exact: true }),
  ).toBeVisible();

  // After a reload the resolved decision stays closed on the server with the chosen preset.
  await page.reload();
  await expect(
    page.getByRole("main").getByText(t("decisions", "status.resolved"), { exact: true }),
  ).toBeVisible();
  await expect(outcome.getByText(t("decisions", "preset.update_page"))).toBeVisible();
  await expect(answer).toHaveCount(0);
});

test("publishing stays clickable beside the wide history panel at 820x900 and 1280x800, and annotations sync live to a read-only viewer", async ({
  page,
  browser,
  locale,
  server,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(60_000);
  const owner = await seedUser({ workspace: "Harbour Press" });
  const reader = await seedUser({ joins: { by: owner, role: "member" } });
  const ownerApi = await apiAs(owner);
  const readerApi = await apiAs(reader);
  const title = "Shift discount cap";
  const created = await createPolicy(ownerApi, owner, title, "The maximum discount is 10%.");
  const promoted = await ok<{ outcome: string }>(
    await ownerApi.post(`/api/v1/workspaces/${owner.workspace.id}/wiki/pages/${created.slug}/promote`, {
      data: { parentVersion: created.version },
    }),
    "promote target policy",
  );
  expect(promoted.outcome).toBe("promoted");
  const conflictingDraft = await createPolicy(
    ownerApi,
    owner,
    "Summer discount draft",
    "The maximum discount is 20%.",
  );
  const proposed = await ok<{ outcome: string }>(
    await ownerApi.post(
      `/api/v1/workspaces/${owner.workspace.id}/wiki/pages/${conflictingDraft.slug}/promote`,
      {
        data: {
          parentVersion: conflictingDraft.version,
          resolution: "propose",
          proposals: [
            {
              slug: created.slug,
              note: "Raise cap for summer",
              edits: [{ oldStr: "10%", newStr: "20%" }],
            },
          ],
        },
      },
    ),
    "propose change on target policy",
  );
  expect(proposed.outcome).toBe("proposed");
  await signIn(owner);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${created.slug}?mode=edit&about=history`);
  const history = page.getByRole("dialog", { name: t("wiki", "history.title", { title }) });
  const editor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title }) });
  await expect(history).toBeVisible();
  await expect(editor).toHaveAttribute("contenteditable", "true");

  const publishWithWidePanel = async (width: number, height: number, addition: string, version: number) => {
    await page.setViewportSize({ width, height });
    await expect(history).toBeVisible();
    await editor.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(addition);
    const proposalsButton = page.getByRole("button", { name: t("wiki", "proposals.title", { count: 1 }) });
    const publishButton = page.getByRole("button", { name: t("wiki", "draft.publish"), exact: true });
    const actionsButton = page.getByRole("button", { name: t("wiki", "page.actions") });
    await expect(proposalsButton).toBeVisible();
    await expect(publishButton).toBeVisible();
    await expect(actionsButton).toBeVisible();
    const [proposalsBox, publishBox, actionsBox, historyBox] = await Promise.all([
      proposalsButton.boundingBox(),
      publishButton.boundingBox(),
      actionsButton.boundingBox(),
      history.boundingBox(),
    ]);
    if (proposalsBox === null || publishBox === null || actionsBox === null || historyBox === null)
      throw new Error("toolbar actions or history panel are not on screen");
    expect(proposalsBox.x + proposalsBox.width).toBeLessThanOrEqual(historyBox.x);
    expect(publishBox.x + publishBox.width).toBeLessThanOrEqual(historyBox.x);
    expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(historyBox.x);
    await publishButton.click();
    await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.inReview") })).toBeVisible();
    await expect(
      page.getByRole("status").filter({ hasText: t("wiki", "draft.officialPinned", { version: 2 }) }),
    ).toBeVisible();
    await expect(history.getByText(t("wiki", "history.version", { version }))).toBeVisible();
  };

  await publishWithWidePanel(1280, 800, " Applies to all orders.", 3);
  await publishWithWidePanel(820, 900, " Reviewed weekly.", 4);

  // Lock the page so the second session connects strictly read-only, then prove live comment sync.
  await ok(
    await ownerApi.post(`/api/v1/workspaces/${owner.workspace.id}/wiki/pages/${created.slug}/lock`, {
      data: { locked: true },
    }),
    "lock page",
  );
  const readerContext = await browser.newContext({
    baseURL: server.url,
    locale,
    storageState: await readerApi.storageState(),
  });
  try {
    const readerPage = await readerContext.newPage();
    await readerPage.goto(`/workspace/${owner.workspace.id}/wiki/${created.slug}?about=notes`);
    await expect(
      readerPage.getByRole("status").filter({ hasText: t("wiki", "draft.inReview") }),
    ).toBeVisible();
    await expect(
      readerPage.getByRole("status").filter({ hasText: t("wiki", "draft.officialPinned", { version: 2 }) }),
    ).toBeVisible();
    const readerNotes = readerPage.getByRole("dialog", { name: t("wiki", "about.notes") });
    await expect(readerNotes.getByText(t("wiki", "comments.empty"))).toBeVisible();

    const comment = await ok<{ id: string }>(
      await ownerApi.post(`/api/v1/workspaces/${owner.workspace.id}/wiki/pages/${created.slug}/comments`, {
        data: { body: "Boiler gauge needs calibration." },
      }),
      "create comment",
    );
    await expect(readerNotes.getByText("Boiler gauge needs calibration.")).toBeVisible();

    await ok(
      await ownerApi.put(
        `/api/v1/workspaces/${owner.workspace.id}/wiki/annotations/${comment.id}/resolution`,
        { data: {} },
      ),
      "resolve comment",
    );
    await expect(readerNotes.getByText(t("wiki", "comments.resolvedBy", { who: owner.name }))).toBeVisible();
  } finally {
    await readerContext.close();
  }
});
