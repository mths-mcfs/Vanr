// Global shortcuts, accent-folded fuzzy CommandPalette, accessible ShortcutsDialog WCAG contrast,
// and pre-dispatch editor protection in real Chromium against the PGlite-backed server.
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, type SeededMember, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

async function seedShortcutsWorkspace(api: APIRequestContext, owner: SeededMember) {
  const base = `/api/v1/workspaces/${owner.workspace.id}`;
  const listed = await api.get(`${base}/channels`);
  expect(listed.ok()).toBe(true);
  const { channels } = (await listed.json()) as { channels: { id: string; isGeneral: boolean }[] };
  const generalId = channels.find((channel) => channel.isGeneral)?.id;
  if (generalId === undefined) throw new Error("the workspace has no #general");

  const { id: agentId } = await principalAgent(api, owner, { name: "Reunião", channelIds: [generalId] });

  const pageRes = await api.post(`${base}/wiki/pages`, {
    data: { title: "Ações da semana", body: "Initial notes." },
  });
  expect(pageRes.ok()).toBe(true);
  const { slug: wikiSlug } = (await pageRes.json()) as { slug: string };

  const baseRes = await api.post(`${base}/bases/import`, {
    data: { title: "Metrics", csv: "Name,Value\nItem,1" },
  });
  expect(baseRes.ok()).toBe(true);
  const { id: baseId } = (await baseRes.json()) as { id: string };

  return { generalId, agentId, wikiSlug, baseId };
}

/** Verifies computed WCAG >= 4.5:1 text and >= 3:1 UI contrast on ShortcutsDialog across themes and all 4 accents. */
async function assertShortcutsDialogContrast(page: Page) {
  const themes = ["light", "dark"] as const;
  const accents = ["mono", "violet", "amber", "sage"] as const;

  // Disable color transitions while synchronously cycling themes/accents so getComputedStyle reads settled tokens.
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    for (const theme of themes) {
      for (const accent of accents) {
        const results = await page.evaluate(
          ({ themeName, accentName }) => {
            const root = document.documentElement;
            root.setAttribute("data-theme", themeName);
            root.setAttribute("data-grain", "off");
            if (accentName === "mono") root.removeAttribute("data-accent");
            else root.setAttribute("data-accent", accentName);

            const parseRgb = (cssColor: string): [number, number, number, number] | null => {
              const match = cssColor.match(
                /rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[,\s/]+([0-9.]+))?\s*\)/i,
              );
              if (!match) return null;
              return [
                Number(match[1]),
                Number(match[2]),
                Number(match[3]),
                match[4] === undefined ? 1 : Number(match[4]),
              ];
            };

            const luminance = (r: number, g: number, b: number): number => {
              const channel = (v: number) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
              };
              return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
            };

            const contrastRatio = (fg: [number, number, number], bg: [number, number, number]): number => {
              const l1 = luminance(fg[0], fg[1], fg[2]);
              const l2 = luminance(bg[0], bg[1], bg[2]);
              const lighter = Math.max(l1, l2);
              const darker = Math.min(l1, l2);
              return (lighter + 0.05) / (darker + 0.05);
            };

            const opaqueBgOf = (el: Element): [number, number, number] => {
              let cur: Element | null = el;
              while (cur) {
                const parsed = parseRgb(getComputedStyle(cur).backgroundColor);
                if (parsed && parsed[3] >= 0.99) return [parsed[0], parsed[1], parsed[2]];
                cur = cur.parentElement;
              }
              return themeName === "dark" ? [25, 25, 25] : [246, 244, 236];
            };

            const dialog = document.querySelector('[role="dialog"].shortcuts');
            if (!dialog)
              return { text: [{ selector: "dialog", ratio: 0 }], ui: [{ selector: "dialog", ratio: 0 }] };

            const selectors = [
              ".vr-dialog__title",
              ".vr-dialog__description",
              ".shortcuts__heading",
              ".shortcuts__label",
              ".shortcut__key",
              ".shortcut__then",
            ];
            const text = selectors.map((selector) => {
              const node = dialog.querySelector(selector);
              if (!node) return { selector, ratio: 0 };
              const fg = parseRgb(getComputedStyle(node).color);
              const bg = opaqueBgOf(node);
              return {
                selector,
                ratio: fg ? contrastRatio([fg[0], fg[1], fg[2]], bg) : 0,
              };
            });

            const ui: { selector: string; ratio: number }[] = [];
            const keycap = dialog.querySelector(".shortcut__key");
            if (keycap) {
              const border = parseRgb(getComputedStyle(keycap).borderTopColor);
              const keyBg = opaqueBgOf(keycap);
              const parentBg = keycap.parentElement ? opaqueBgOf(keycap.parentElement) : keyBg;
              ui.push({
                selector: ".shortcut__key border vs parent",
                ratio: border ? contrastRatio([border[0], border[1], border[2]], parentBg) : 0,
              });
              ui.push({
                selector: ".shortcut__key border vs fill",
                ratio: border ? contrastRatio([border[0], border[1], border[2]], keyBg) : 0,
              });
            } else {
              ui.push({ selector: ".shortcut__key", ratio: 0 });
            }

            const closeBtn = dialog.querySelector(".vr-dialog__header button");
            if (closeBtn) {
              const fg = parseRgb(getComputedStyle(closeBtn).color);
              const bg = opaqueBgOf(closeBtn);
              ui.push({
                selector: ".vr-dialog__header button icon",
                ratio: fg ? contrastRatio([fg[0], fg[1], fg[2]], bg) : 0,
              });
            } else {
              ui.push({ selector: ".vr-dialog__header button", ratio: 0 });
            }

            return { text, ui };
          },
          { themeName: theme, accentName: accent },
        );

        for (const { selector, ratio } of results.text) {
          expect(ratio, `${theme}/${accent} ${selector} WCAG text contrast`).toBeGreaterThanOrEqual(4.5);
        }
        for (const { selector, ratio } of results.ui) {
          expect(ratio, `${theme}/${accent} ${selector} WCAG UI contrast`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  } finally {
    await page.emulateMedia({ reducedMotion: null });
  }
}

test("global chords, ? shortcuts dialog contrast, fuzzy accent-folded Mod+K, and editor passthrough", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const owner = await seedUser({ workspace: "Shortcuts Studio" });
  const api = await apiAs(owner);
  const { generalId, wikiSlug, baseId } = await seedShortcutsWorkspace(api, owner);
  const wsHome = `/workspace/${owner.workspace.id}`;

  await signIn(owner);
  await page.goto(wsHome);
  await expect(page.getByRole("heading", { level: 1, name: owner.workspace.name })).toBeVisible();
  await expect(page.getByRole("link", { name: /general/ })).toBeVisible();

  // 1. Navigation chords g w / g f / g a / g c / g h land on the real routes.
  await page.keyboard.press("g");
  await page.keyboard.press("w");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/wiki$`));
  await expect(page.getByRole("heading", { level: 1, name: t("shell", "route.wiki") })).toBeVisible();

  await page.keyboard.press("g");
  await page.keyboard.press("f");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/files$`));
  await expect(page.getByRole("heading", { level: 1, name: t("shell", "route.files") })).toBeVisible();

  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/assignments$`));
  await expect(page.getByRole("heading", { level: 1, name: t("shell", "route.assignments") })).toBeVisible();

  await page.keyboard.press("g");
  await page.keyboard.press("c");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/channel/${generalId}$`));

  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await expect(page).toHaveURL(new RegExp(`${wsHome}$`));

  // 2. `?` opens the accessible ShortcutsDialog and keeps >= 4.5:1 contrast across light/dark + all 4 accents.
  await page.keyboard.press("?");
  const shortcutsDialog = page.getByRole("dialog", { name: t("shell", "shortcuts.title") });
  await expect(shortcutsDialog).toBeVisible();
  await expect(shortcutsDialog.getByText(t("shell", "shortcuts.then")).first()).toBeVisible();
  await assertShortcutsDialogContrast(page);

  // Restore default light theme and close dialog with Escape.
  await page.evaluate(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-grain");
  });
  await page.keyboard.press("Escape");
  await expect(shortcutsDialog).toBeHidden();

  // 3. Fuzzy + accent-folded Mod+K search across open tabs and agents.
  // Visit the accented wiki page first so it becomes an open tab in TabStore, then return home.
  const wikiEditor = page.getByRole("textbox", {
    name: t("wiki", "page.editor", { title: "Ações da semana" }),
  });
  await page.goto(`${wsHome}/wiki/${wikiSlug}`);
  await expect(wikiEditor).toBeVisible();
  await page.goto(wsHome);
  await expect(page.getByRole("heading", { level: 1, name: owner.workspace.name })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+k");
  const combobox = page.getByRole("combobox", { name: t("shell", "palette.title") });
  await expect(combobox).toBeVisible();
  await combobox.fill("reunao");
  await expect(page.getByRole("option", { name: "Reunião" })).toBeVisible();
  await page.keyboard.press("Enter");
  // The Principal Agent's direct message is its own place.
  await expect(page).toHaveURL(new RegExp(`${wsHome}/agent$`));

  // Jump back to the open accented wiki page tab via accent-folded query `acoes`.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(combobox).toBeVisible();
  await combobox.fill("acoes");
  await expect(page.getByRole("option", { name: "Ações da semana" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(combobox).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${wsHome}/wiki/${wikiSlug}$`));

  // 4. Typing g, h, ? and pressing Mod+B inside real Milkdown wiki editor must stay 100% untouched.
  await expect(
    page.getByRole("status").filter({ hasText: t("wiki", "draft.published", { version: 1 }) }),
  ).toBeVisible();
  await expect(wikiEditor).toBeVisible();
  // The page opens to read: its own Edit action puts the text in edit mode, as a person does.
  await page.getByRole("button", { name: t("wiki", "page.edit") }).click();
  await expect(wikiEditor).toHaveAttribute("contenteditable", "true");
  await wikiEditor.click();
  await expect(wikiEditor).toBeFocused();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" gh? ");
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("strong");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/wiki/${wikiSlug}\\?mode=edit$`));
  await expect(shortcutsDialog).toBeHidden();
  await expect(page.getByRole("region", { name: t("shell", "channels.title") })).toBeVisible();
  await expect(wikiEditor).toContainText("gh?");
  await expect(wikiEditor.locator("strong")).toContainText("strong");

  // 5. Typing g, h, ? and pressing Mod+B inside the real chat composer must stay 100% untouched.
  await page.goto(`${wsHome}/channel/${generalId}`);
  const composer = page.getByRole("textbox", {
    name: t("chat", "composer.hintChannel", { channel: "general" }),
  });
  await expect(composer).toBeVisible();
  await composer.click();
  await expect(composer).toBeFocused();
  await page.keyboard.type("gh? ");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/channel/${generalId}$`));
  await expect(shortcutsDialog).toBeHidden();
  await expect(page.getByRole("region", { name: t("shell", "channels.title") })).toBeVisible();
  await expect(composer).toHaveValue(/gh\? \*\*/);

  // 6. Typing g, h, ? and pressing Mod+B inside the real Base CodeMirror formula editor stays untouched.
  await page.goto(`${wsHome}/bases/${baseId}`);
  await page.getByRole("button", { name: t("files", "property.new") }).click();
  const propertyDialog = page.getByRole("dialog", { name: t("files", "property.new") });
  await propertyDialog
    .getByRole("combobox", { name: t("files", "property.type") })
    .selectOption({ label: t("files", "type.formula") });
  const formula = propertyDialog.getByRole("textbox", { name: t("files", "formula.label") });
  await expect(formula).toBeVisible();
  await formula.click();
  await page.keyboard.type('"gh?"');
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page).toHaveURL(new RegExp(`${wsHome}/bases/${baseId}(?:\\?|$)`));
  await expect(shortcutsDialog).toBeHidden();
  await expect(formula).toHaveText('"gh?"');
});
