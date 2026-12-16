// End-to-end journeys for the Notion-grade Wiki experience (#392):
// 1. Instant full-screen creation, icon/cover/template, sidebar hierarchy, favorites, filter & breadcrumbs.
// 2. Rich editor blocks (/callout, /code with Shiki, /toggle, /image upload, cold /base embed), BubbleMenu & BlockMenu.
// 3. Knowledge graph (@ mentions, [[ quick subpage creation, LinkPreview & BacklinksFooter).
// 4. Floating PageToc, live inline comment highlights on repeated words (#111), non-overlapping side panel (#348),
//    PageStatusStrip provenance, and readable History diff + restore.
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { SeededMember } from "./fixtures.ts";
import { expect, type Text, test } from "./fixtures.ts";
import { browserOf } from "./helpers.ts";

/** Valid minimal 1×1 PNG for inline image upload tests. */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function createPage(
  api: APIRequestContext,
  owner: SeededMember,
  input: { title: string; body: string },
): Promise<string> {
  const created = await api.post(`/api/v1/workspaces/${owner.workspace.id}/wiki/pages`, { data: input });
  if (!created.ok()) throw new Error(`create page: HTTP ${created.status()} ${await created.text()}`);
  return ((await created.json()) as { slug: string }).slug;
}

/** Selects the `occurrence`-th (0-based) match of `word` inside `editor` as a DOM TextSelection. */
async function selectOccurrence(editor: Locator, word: string, occurrence = 0) {
  await editor.evaluate(
    (element, [target, nth]) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        let from = text.indexOf(target);
        while (from >= 0) {
          if (seen === nth) {
            window.getSelection()?.setBaseAndExtent(node, from, node, from + target.length);
            return;
          }
          seen += 1;
          from = text.indexOf(target, from + target.length);
        }
      }
      throw new Error(`occurrence ${nth} of "${target}" not found`);
    },
    [word, occurrence] as const,
  );
}

/** Opens the lateral `+` button on `block`, creating a fresh empty paragraph after it with slash dismissed. */
async function appendParagraphAfter(page: Page, t: Text, block: Locator) {
  await block.scrollIntoViewIfNeeded();
  const addButton = page.getByRole("button", { name: t("wiki", "block.add") });
  await expect(async () => {
    await block.hover();
    await expect(addButton).toBeVisible({ timeout: 500 });
    await addButton.click({ timeout: 500 });
  }).toPass();
  // `+` opens the forced slash menu on the new paragraph; dismiss so callers can type explicit `/...` commands.
  const slashMenu = page.getByRole("listbox", { name: t("wiki", "slash.label") });
  if (await slashMenu.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(slashMenu).toBeHidden();
  }
}

test("instant full-screen page creation, icon/cover/template, sidebar tree, favorites, quick filter, and breadcrumbs", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(60_000);
  const owner = await seedUser({ workspace: "Northstar Studio" });
  const api = await apiAs(owner);
  // Seed an unrelated page so the sidebar quick filter proves non-matching entries disappear.
  await createPage(api, owner, { title: "Unrelated archive", body: "Historical notes." });

  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/wiki`);

  // Instant creation: opens directly in full-screen ?mode=edit with focused title input and no modal dialog.
  await page.getByRole("button", { name: t("wiki", "create.action") }).click();
  await expect(page).toHaveURL(/\/wiki\/[^/?]+\?mode=edit$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const parentTitle = "Operations handbook";
  const titleInput = page.getByRole("textbox", { name: t("wiki", "page.title") });
  await expect(titleInput).toBeFocused();
  await titleInput.fill(parentTitle);
  await titleInput.press("Enter");

  const breadcrumbs = page.getByRole("navigation", { name: t("wiki", "page.breadcrumb") });
  await expect(breadcrumbs).toContainText(parentTitle);
  const editor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title: parentTitle }) });
  await expect(editor).toHaveAttribute("contenteditable", "true");

  // Pick a page icon from the curated popover.
  await page.getByRole("button", { name: t("wiki", "icon.add") }).click();
  const iconPicker = page.getByRole("dialog", { name: t("wiki", "icon.picker") });
  await expect(iconPicker).toBeVisible();
  await iconPicker.getByRole("button", { name: "🚀" }).click();
  await expect(page.getByRole("button", { name: t("wiki", "icon.change") })).toContainText("🚀");

  // Pick a preset cover banner.
  await page.getByRole("button", { name: t("wiki", "cover.add") }).click();
  const coverPicker = page.getByRole("dialog", { name: t("wiki", "cover.picker") });
  await expect(coverPicker).toBeVisible();
  await coverPicker.getByRole("button", { name: t("wiki", "cover.preset.ocean") }).click();
  await expect(page.getByTestId("wiki-page-cover")).toHaveAttribute("data-cover-preset", "ocean");

  // Apply a built-in starter template on the empty body.
  const templates = page.getByRole("region", { name: t("wiki", "templates.heading") });
  await expect(templates).toBeVisible();
  await templates.getByRole("button", { name: t("wiki", "templates.starter.runbook") }).click();
  const firstTemplateHeading =
    t("wiki", "templates.body.runbook")
      .split("\n")
      .find((line) => line.startsWith("## "))
      ?.replace(/^##\s+/, "") ?? "";
  expect(firstTemplateHeading).not.toBe("");
  await expect(editor.getByRole("heading", { name: firstTemplateHeading })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.unpublished") })).toBeVisible();

  // Publish the template body.
  await page.getByRole("button", { name: t("wiki", "draft.publish") }).click();
  await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.unpublished") })).toHaveCount(0);
  await expect(page.getByRole("button", { name: t("wiki", "draft.publish") })).toHaveCount(0);

  // Favorite the page and confirm it appears in WikiSidebar's Favorites section.
  await page.getByRole("button", { name: t("wiki", "page.favorite") }).click();
  await expect(page.getByRole("button", { name: t("wiki", "page.unfavorite") })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const favoritesSection = page.getByRole("region", { name: t("wiki", "sidebar.favorites") });
  await expect(favoritesSection.getByRole("link", { name: parentTitle })).toBeVisible();

  // Create a subpage from the sidebar's lateral `+` button.
  const pagesSection = page.getByRole("region", { name: t("wiki", "sidebar.pages") });
  const parentSidebarLink = pagesSection.getByRole("link", { name: parentTitle });
  await parentSidebarLink.hover();
  await pagesSection
    .getByRole("button", { name: t("wiki", "sidebar.newSubpage", { title: parentTitle }) })
    .click();

  await expect(page).toHaveURL(/\/wiki\/[^/?]+\?mode=edit$/);
  const subTitle = "Incident checklist";
  const subTitleInput = page.getByRole("textbox", { name: t("wiki", "page.title") });
  await expect(subTitleInput).toBeFocused();
  await subTitleInput.fill(subTitle);
  await subTitleInput.press("Enter");
  await expect(breadcrumbs).toContainText(subTitle);
  await expect(breadcrumbs.getByRole("link", { name: parentTitle })).toBeVisible();

  // Inline quick filter narrows the sidebar tree and restores all items when cleared.
  const filterInput = page.getByRole("searchbox", { name: t("wiki", "sidebar.filter") });
  await filterInput.fill("Incident");
  await expect(pagesSection.getByRole("link", { name: subTitle })).toBeVisible();
  await expect(pagesSection.getByRole("link", { name: "Unrelated archive" })).toHaveCount(0);
  await page.getByRole("button", { name: t("wiki", "sidebar.clearFilter") }).click();
  await expect(pagesSection.getByRole("link", { name: "Unrelated archive" })).toBeVisible();

  // Reload and confirm tree hierarchy, favorites, and clickable breadcrumb navigation all persist.
  await page.reload();
  await expect(breadcrumbs).toContainText(subTitle);
  await expect(breadcrumbs.getByRole("link", { name: parentTitle })).toBeVisible();
  await expect(favoritesSection.getByRole("link", { name: parentTitle })).toBeVisible();
  await expect(pagesSection.getByRole("link", { name: subTitle })).toBeVisible();

  await breadcrumbs.getByRole("link", { name: parentTitle }).click();
  await expect(page.getByRole("heading", { level: 1, name: parentTitle })).toBeVisible();
  await expect(page.getByTestId("wiki-page-cover")).toHaveAttribute("data-cover-preset", "ocean");
  await expect(page.getByRole("button", { name: t("wiki", "icon.change") })).toContainText("🚀");
  await expect(page.getByRole("button", { name: t("wiki", "page.unfavorite") })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page
      .getByRole("textbox", { name: t("wiki", "page.editor", { title: parentTitle }) })
      .getByRole("heading", { name: firstTemplateHeading }),
  ).toBeVisible();
});

test("rich editor blocks (/callout, /code Shiki, /toggle, /image upload, cold /base embed), BubbleMenu, and BlockMenu", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(90_000);
  const owner = await seedUser({ workspace: "Foundry Docs" });
  const api = await apiAs(owner);

  // Create a populated Base via API without ever visiting Drive or Bases in this browser session.
  const imported = await api.post(`/api/v1/workspaces/${owner.workspace.id}/bases/import`, {
    data: { title: "Launch Checklist", csv: "Name,Owner\nVerify builds,Ada\nPublish notes,Leo" },
  });
  expect(imported.ok()).toBe(true);

  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/wiki`);
  await page.getByRole("button", { name: t("wiki", "create.action") }).click();

  const title = "Rich Editor Showcase";
  const titleInput = page.getByRole("textbox", { name: t("wiki", "page.title") });
  await expect(titleInput).toBeFocused();
  await titleInput.fill(title);
  await titleInput.press("Enter");

  const editor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title }) });
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.click();

  // Plain paragraphs for BubbleMenu and BlockMenu verification.
  await page.keyboard.type("Alpha release notes.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Beta rollout plan.");

  // BubbleMenu: select "release" and apply Bold + Highlight.
  await selectOccurrence(editor, "release", 0);
  const bubble = page.getByRole("toolbar", { name: t("wiki", "bubble.label") });
  await expect(bubble).toBeVisible();
  await bubble.getByRole("button", { name: t("wiki", "bubble.bold") }).click();
  await bubble.getByRole("button", { name: t("wiki", "bubble.highlight") }).click();
  await expect(editor.locator("strong").filter({ hasText: "release" })).toBeVisible();
  await expect(editor.locator("mark").filter({ hasText: "release" })).toBeVisible();

  // BlockMenu: hover "Beta rollout plan.", open the lateral drag handle menu, and duplicate it.
  const betaParagraph = editor.locator(":scope > p").filter({ hasText: /^Beta rollout plan\.$/ });
  await betaParagraph.click();
  const gripButton = page.getByRole("button", { name: t("wiki", "block.menu") });
  await expect(async () => {
    await betaParagraph.hover();
    await expect(gripButton).toBeVisible({ timeout: 500 });
    await gripButton.click({ timeout: 500 });
  }).toPass();
  const blockMenu = page.getByRole("menu", { name: t("wiki", "block.menu") });
  await expect(blockMenu).toBeVisible();
  await blockMenu.getByRole("menuitem", { name: t("wiki", "block.duplicate") }).click();
  await expect(betaParagraph).toHaveCount(2);

  const slashMenu = page.getByRole("listbox", { name: t("wiki", "slash.label") });

  // 1. /callout
  await appendParagraphAfter(page, t, betaParagraph.last());
  await page.keyboard.type("/callout");
  await slashMenu.getByRole("option", { name: t("wiki", "slash.callout"), exact: true }).click();
  const callout = editor.locator('blockquote.wiki-callout[data-callout="info"]');
  await expect(callout).toBeVisible();
  await page.keyboard.type("Freeze deploys before release.");
  await expect(callout).toContainText("Freeze deploys before release.");

  // 2. /code -> TypeScript + Shiki syntax highlight
  await appendParagraphAfter(page, t, callout);
  await page.keyboard.type("/code");
  await slashMenu.getByRole("option", { name: t("wiki", "slash.code"), exact: true }).click();
  const codeBlock = editor.locator(".wiki-code");
  await expect(codeBlock).toBeVisible();
  await codeBlock.getByRole("combobox", { name: t("wiki", "code.language") }).selectOption("typescript");
  await codeBlock.locator("pre").click();
  await page.keyboard.type("const release: number = 42;");
  await expect(editor.locator('.wiki-code[data-lang="typescript"][data-highlighted="true"]')).toBeVisible({
    timeout: 15_000,
  });
  await expect(codeBlock.locator(".wiki-code__token").first()).toBeVisible();

  // 3. /toggle -> expand & collapse
  await appendParagraphAfter(page, t, codeBlock);
  await page.keyboard.type("/toggle");
  await slashMenu.getByRole("option", { name: t("wiki", "slash.toggle"), exact: true }).click();
  const toggle = editor.locator("details.wiki-toggle");
  await expect(toggle).toHaveAttribute("data-open", "true");
  await page.keyboard.type("Rollout checklist");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Verify migrations first.");
  await expect(toggle.getByText("Verify migrations first.")).toBeVisible();
  await toggle.getByRole("button", { name: t("wiki", "toggle.collapse") }).click();
  await expect(toggle).toHaveAttribute("data-open", "false");
  await expect(toggle.getByText("Verify migrations first.")).toBeHidden();
  await toggle.getByRole("button", { name: t("wiki", "toggle.expand") }).click();
  await expect(toggle).toHaveAttribute("data-open", "true");
  await expect(toggle.getByText("Verify migrations first.")).toBeVisible();

  // 4. /image -> inline PNG upload
  await appendParagraphAfter(page, t, toggle);
  await page.keyboard.type("/image");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    slashMenu.getByRole("option", { name: t("wiki", "slash.image"), exact: true }).click(),
  ]);
  await chooser.setFiles({
    name: "status-badge.png",
    mimeType: "image/png",
    buffer: TINY_PNG,
  });
  const uploadedImage = editor.getByRole("img", { name: "status-badge.png" });
  await expect(uploadedImage).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => uploadedImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);

  // 5. /base -> choose Base and view in picker
  await appendParagraphAfter(page, t, editor.locator(":scope > p").last());
  await page.keyboard.type("/base");
  await slashMenu.getByRole("option", { name: t("wiki", "slash.base"), exact: true }).click();
  const basePicker = page.getByRole("dialog", { name: t("wiki", "baseEmbed.pickerTitle") });
  await expect(basePicker).toBeVisible();
  const baseSelect = basePicker.getByLabel(t("wiki", "baseEmbed.pickerBase"));
  await expect(baseSelect).toBeEnabled();
  await baseSelect.selectOption({ label: "Launch Checklist" });
  const viewSelect = basePicker.getByLabel(t("wiki", "baseEmbed.pickerView"));
  await expect(viewSelect).toBeEnabled();
  await expect.poll(async () => viewSelect.inputValue()).not.toBe("");
  await basePicker.getByRole("button", { name: t("wiki", "baseEmbed.pickerConfirm") }).click();
  await expect(basePicker).toBeHidden();

  const embedCard = editor.locator(".wiki-base-embed__card");
  await expect(embedCard).toBeVisible({ timeout: 15_000 });
  await expect(embedCard).toContainText("Launch Checklist");
  await expect(
    embedCard
      .getByRole("table")
      .getByRole("textbox", { name: t("files", "cell.label", { prop: "Name", row: "Verify builds" }) }),
  ).toHaveValue("Verify builds");

  // Publish the page.
  await page.getByRole("button", { name: t("wiki", "draft.publish"), exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.unpublished") })).toHaveCount(0);
  await expect(page.getByRole("button", { name: t("wiki", "draft.publish"), exact: true })).toHaveCount(0);

  // Cold full reload directly onto the read URL (having never visited Drive/Files in this session).
  const readUrl = new URL(page.url()).pathname;
  await page.goto("about:blank");
  await page.goto(readUrl);

  const readEditor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title }) });
  await expect(readEditor).toBeVisible();
  await expect(readEditor.locator("strong").filter({ hasText: "release" })).toBeVisible();
  await expect(readEditor.locator("mark").filter({ hasText: "release" })).toBeVisible();
  await expect(readEditor.locator(":scope > p").filter({ hasText: /^Beta rollout plan\.$/ })).toHaveCount(2);

  // Callout intact.
  await expect(readEditor.locator('blockquote.wiki-callout[data-callout="info"]')).toContainText(
    "Freeze deploys before release.",
  );

  // Shiki TypeScript code block highlighted intact.
  const readCode = readEditor.locator('.wiki-code[data-lang="typescript"][data-highlighted="true"]');
  await expect(readCode).toBeVisible({ timeout: 15_000 });
  await expect(readCode.locator(".wiki-code__token").first()).toBeVisible();
  await expect(readCode).toContainText("const release: number = 42;");

  // Toggle intact and interactive in read-only mode.
  const readToggle = readEditor.locator("details.wiki-toggle");
  await expect(readToggle).toContainText("Rollout checklist");
  await expect(readToggle.getByText("Verify migrations first.")).toBeVisible();
  await readToggle.getByRole("button", { name: t("wiki", "toggle.collapse") }).click();
  await expect(readToggle).toHaveAttribute("data-open", "false");
  await expect(readToggle.getByText("Verify migrations first.")).toBeHidden();
  await readToggle.getByRole("button", { name: t("wiki", "toggle.expand") }).click();
  await expect(readToggle).toHaveAttribute("data-open", "true");
  await expect(readToggle.getByText("Verify migrations first.")).toBeVisible();

  // Inline image intact and decoded.
  const readImg = readEditor.getByRole("img", { name: "status-badge.png" });
  await expect(readImg).toBeVisible();
  await expect
    .poll(async () => readImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);

  // Embedded Base view cold-loaded with live interactive table rows intact.
  const readEmbed = readEditor.locator(".wiki-base-embed__card");
  await expect(readEmbed).toBeVisible({ timeout: 15_000 });
  await expect(readEmbed).toContainText("Launch Checklist");
  const readGrid = readEmbed.getByRole("table");
  await expect(
    readGrid.getByRole("textbox", { name: t("files", "cell.label", { prop: "Name", row: "Verify builds" }) }),
  ).toHaveValue("Verify builds");
  await expect(
    readGrid.getByRole("textbox", { name: t("files", "cell.label", { prop: "Name", row: "Publish notes" }) }),
  ).toHaveValue("Publish notes");
});

test("knowledge graph: @ person mention chip, [[ quick subpage creation, LinkPreview hover card, and BacklinksFooter", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(60_000);
  const owner = await seedUser({ workspace: "Atlas Labs" });
  const teammate = await seedUser({ joins: { by: owner } });
  const hubTitle = "Architecture hub";
  const slug = await createPage(await apiAs(owner), owner, {
    title: hubTitle,
    body: "Core design references.",
  });

  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${slug}?mode=edit`);

  const editor = page.getByRole("textbox", { name: t("wiki", "page.editor", { title: hubTitle }) });
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");

  // Insert an @ person mention and confirm it resolves into a clickable chip without leaking raw @(vanr:...) syntax.
  await page.keyboard.type(`Reviewer: @${teammate.name}`);
  const mentionMenu = page.getByRole("listbox", { name: t("wiki", "mention.label") });
  await expect(mentionMenu).toBeVisible();
  await mentionMenu.getByRole("option", { name: new RegExp(`^${teammate.name}\\b`) }).click();

  const mentionChip = editor.locator("a.wiki-mention--person").filter({ hasText: `@${teammate.name}` });
  await expect(mentionChip).toBeVisible();
  await expect(mentionChip).toHaveAttribute("href", /^\//);
  await expect(editor).not.toContainText("@(vanr:");

  // Create and link a subpage inline via [[ quick subpage creation.
  await page.keyboard.press("Enter");
  const subpageTitle = "Service checklist";
  await page.keyboard.type(`Next: [[${subpageTitle}`);
  const linkMenu = page.getByRole("listbox", { name: t("wiki", "link.label") });
  await expect(linkMenu).toBeVisible();
  await linkMenu
    .getByRole("option", { name: t("wiki", "mention.createSubpage", { title: subpageTitle }) })
    .click();

  const wikiLink = editor.locator("a.wiki-link").filter({ hasText: subpageTitle });
  await expect(wikiLink).toBeVisible();
  await expect(wikiLink).not.toHaveAttribute("data-missing", "true");

  // Publish so the backlink is indexed on the target page.
  await page.getByRole("button", { name: t("wiki", "draft.publish") }).click();
  await expect(
    page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 2 }) }),
  ).toBeVisible();

  // Hover the wiki_link and confirm LinkPreview card appears with title and parent breadcrumb.
  await wikiLink.hover();
  const preview = page.getByRole("tooltip", { name: t("wiki", "preview.label") });
  await expect(preview).toBeVisible();
  await expect(preview).toContainText(subpageTitle);
  await expect(preview).toContainText(hubTitle);

  // Follow the link to the subpage and expand BacklinksFooter to confirm the inbound backlink.
  await wikiLink.click();
  await expect(page.getByRole("heading", { level: 1, name: subpageTitle })).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: t("wiki", "page.breadcrumb") })
      .getByRole("link", { name: hubTitle }),
  ).toBeVisible();

  const backlinks = page.getByRole("region", { name: t("wiki", "backlinks.region") });
  await expect(backlinks).toBeVisible();
  const backlinksToggle = backlinks.getByRole("button", {
    name: t("wiki", "backlinks.heading", { count: 1 }),
  });
  await expect(backlinksToggle).toHaveAttribute("aria-expanded", "false");
  await backlinksToggle.click();
  await expect(backlinksToggle).toHaveAttribute("aria-expanded", "true");
  await expect(backlinks.getByRole("link", { name: new RegExp(hubTitle) })).toBeVisible();
});

test("floating PageToc, live inline comments on repeated word (#111), non-overlapping side panel (#348), PageStatusStrip, and History diff + restore", async ({
  page,
  browser,
  server,
  locale,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  test.setTimeout(90_000);
  const owner = await seedUser({ workspace: "Beacon Ops" });
  const teammate = await seedUser({ joins: { by: owner } });
  const title = "Plant Runbook";
  const filler = Array.from({ length: 28 }, (_, i) => `Operational note paragraph ${i + 1}.`).join("\n\n");
  const body = [
    "## Overview",
    "Inspect the valve before startup.",
    filler,
    "## Maintenance",
    "Inspect the valve after shutdown.",
    filler,
    "## Closing",
    "Lock the control room.",
  ].join("\n\n");
  const slug = await createPage(await apiAs(owner), owner, { title, body });

  // Wide desktop viewport so floating PageToc is visible when the side drawer is closed.
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(owner);
  await page.goto(`/workspace/${owner.workspace.id}/wiki/${slug}?mode=edit`);
  await expect(
    page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 1 }) }),
  ).toBeVisible();
  const editorA = page.getByRole("textbox", { name: t("wiki", "page.editor", { title }) });
  await expect(editorA).toHaveAttribute("contenteditable", "true");

  // Open Tab B as a teammate in read mode (no ?mode=edit).
  const readerContext = await browserOf(browser, server, await apiAs(teammate), locale, {
    width: 1440,
    height: 900,
  });
  try {
    const pageB = await readerContext.newPage();
    await pageB.goto(`/workspace/${owner.workspace.id}/wiki/${slug}`);
    await expect(
      pageB.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 1 }) }),
    ).toBeVisible();
    const editorB = pageB.getByRole("textbox", { name: t("wiki", "page.editor", { title }) });

    // Floating PageToc navigation jumps to headings in the long document.
    const toc = page.getByRole("navigation", { name: t("wiki", "toc.label") });
    await expect(toc).toBeVisible();
    await toc.getByRole("button", { name: "Closing", exact: true }).click();
    await expect(editorA.getByRole("heading", { name: "Closing" })).toBeInViewport();
    await toc.getByRole("button", { name: "Maintenance", exact: true }).click();
    await expect(editorA.getByRole("heading", { name: "Maintenance" })).toBeInViewport();

    // Create a comment anchored specifically to the 2nd occurrence of the repeated word "valve".
    await selectOccurrence(editorA, "valve", 1);
    await page.getByRole("button", { name: t("wiki", "comments.onSelection") }).click();
    const commentText = "Double check the shutdown valve seal.";
    await page.getByRole("textbox", { name: t("wiki", "comments.new") }).fill(commentText);
    await page.getByRole("button", { name: t("wiki", "comments.send"), exact: true }).click();

    const notesPanelA = page.getByRole("dialog", { name: t("wiki", "about.notes") });
    await expect(notesPanelA.getByText(commentText)).toBeVisible();

    // Verify inline highlight sits on the 2nd paragraph ("after shutdown"), never on the 1st ("before startup").
    const secondParaA = editorA.locator("p").filter({ hasText: "Inspect the valve after shutdown." });
    const firstParaA = editorA.locator("p").filter({ hasText: "Inspect the valve before startup." });
    await expect(secondParaA.locator(".wiki-comment-mark")).toHaveText("valve");
    await expect(firstParaA.locator(".wiki-comment-mark")).toHaveCount(0);

    // Live sync in Tab B without reload (#111): highlight appears on the exact same 2nd occurrence.
    const secondParaB = editorB.locator("p").filter({ hasText: "Inspect the valve after shutdown." });
    const firstParaB = editorB.locator("p").filter({ hasText: "Inspect the valve before startup." });
    const markB = secondParaB.locator(".wiki-comment-mark");
    await expect(markB).toHaveText("valve", { timeout: 15_000 });
    await expect(firstParaB.locator(".wiki-comment-mark")).toHaveCount(0);

    // Clicking the inline highlight in Tab B opens the Notes panel to that thread.
    await markB.scrollIntoViewIfNeeded();
    await markB.click();
    const notesPanelB = pageB.getByRole("dialog", { name: t("wiki", "about.notes") });
    await expect(notesPanelB).toBeVisible();
    await expect(notesPanelB.getByText(commentText)).toBeVisible();

    // Edit in Tab A while the side panel stays open, confirming Publish remains unobstructed (#348).
    const closingLine = editorA.locator("p").filter({ hasText: /^Lock the control room\.$/ });
    await closingLine.scrollIntoViewIfNeeded();
    await closingLine.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Sign the log.");
    await expect(page.getByRole("status").filter({ hasText: t("wiki", "draft.unpublished") })).toBeVisible();

    const publishButton = page.getByRole("button", { name: t("wiki", "draft.publish"), exact: true });
    await expect(publishButton).toBeVisible();
    const [publishBox, panelBox] = await Promise.all([
      publishButton.boundingBox(),
      notesPanelA.boundingBox(),
    ]);
    if (publishBox === null || panelBox === null) {
      throw new Error("publish button or notes panel is not on screen");
    }
    expect(publishBox.x + publishBox.width).toBeLessThanOrEqual(panelBox.x);
    await publishButton.click();
    await expect(
      page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 2 }) }),
    ).toBeVisible();

    // PageStatusStrip shows governance status and provenance authorship counts.
    const statusStrip = page.getByRole("toolbar", { name: t("wiki", "statusStrip.label") });
    await expect(statusStrip).toBeVisible();
    await expect(
      statusStrip.getByRole("button", { name: t("wiki", "statusStrip.status.draft") }),
    ).toBeVisible();
    const provenanceButton = statusStrip.getByRole("button", { name: t("wiki", "provenance.toggle") });
    await provenanceButton.click();
    await expect(provenanceButton).toHaveAttribute("aria-pressed", "true");
    const provenanceRegion = page.getByRole("region", { name: t("wiki", "provenance.region") });
    await expect(provenanceRegion).toBeVisible();
    await expect(provenanceRegion.locator(".wiki-provenance__count--person")).toBeVisible();
    await expect(provenanceRegion.locator(".wiki-provenance__count--agent")).toBeVisible();

    // History drawer: verify Human badge, readable +/- diff lines, and restoring version 1.
    await page.getByRole("button", { name: t("wiki", "page.actions") }).click();
    await page.getByRole("menuitem", { name: t("wiki", "page.history") }).click();
    const history = page.getByRole("dialog", { name: t("wiki", "history.title", { title }) });
    await expect(history).toBeVisible();

    // Author kind badge (Human) and +/- line diff counters & signs.
    await expect(
      history
        .locator('.wiki-history__kind[data-kind="person"]')
        .filter({ hasText: t("wiki", "provenance.human") })
        .first(),
    ).toBeVisible();
    const diffList = history.getByRole("list", { name: t("wiki", "history.lines") });
    await expect(diffList).toBeVisible();
    const delLine = diffList.locator(".wiki-diff__line--del").first();
    const addLine = diffList.locator(".wiki-diff__line--add").first();
    await expect(delLine.locator(".wiki-diff__sign")).toHaveText("-");
    await expect(delLine).toContainText("Lock the control room.");
    await expect(addLine.locator(".wiki-diff__sign")).toHaveText("+");
    await expect(addLine).toContainText("Lock the control room. Sign the log.");

    // Select version 1 and restore it.
    await history
      .getByRole("list", { name: t("wiki", "history.versions") })
      .getByRole("button", { name: new RegExp(t("wiki", "history.version", { version: 1 })) })
      .click();
    await history.getByRole("button", { name: t("wiki", "history.restore", { version: 1 }) }).click();

    await expect(
      page.getByText(t("wiki", "history.restored", { from: 1, version: 3 })).first(),
    ).toBeVisible();
    await expect(editorA).toContainText("Lock the control room.");
    await expect(editorA).not.toContainText("Sign the log.");

    await page.reload();
    await expect(
      page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 3 }) }),
    ).toBeVisible();
    await expect(editorA).toContainText("Lock the control room.");
    await expect(editorA).not.toContainText("Sign the log.");
  } finally {
    await readerContext.close();
  }
});
