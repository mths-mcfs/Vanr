// The bases journey: a person makes a Tasks base with hours, then a Projects base whose rows link to
// tasks through a relation and add up their hours with a rollup. It checks what the person sees, in the
// project's language.
import type { Page } from "@playwright/test";
import { expect, type Text, test } from "./fixtures.ts";

async function newBase(page: Page, t: Text, title: string) {
  await page
    .getByRole("button", { name: t("files", "bases.new") })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: t("files", "bases.new") });
  await dialog.getByRole("textbox", { name: t("files", "bases.name") }).fill(title);
  await dialog.getByRole("button", { name: t("files", "bases.create") }).click();
  await expect(page.getByRole("button", { name: t("files", "base.rename", { title }) })).toBeVisible();
}

async function newProperty(
  page: Page,
  t: Text,
  name: string,
  type: string,
  fill?: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>,
) {
  await page.getByRole("button", { name: t("files", "property.new") }).click();
  const dialog = page.getByRole("dialog", { name: t("files", "property.new") });
  await dialog.getByRole("textbox", { name: t("files", "property.name") }).fill(name);
  await dialog.getByRole("combobox", { name: t("files", "property.type") }).selectOption({ label: type });
  await fill?.(dialog);
  await dialog.getByRole("button", { name: t("files", "property.save") }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: t("files", "property.editNamed", { name }) })).toBeVisible();
}

const cell = (t: Text, prop: string, row: string) => t("files", "cell.label", { prop, row });

test("bases: a relation links projects to tasks and a rollup adds up their hours", async ({
  page,
  t,
  seedUser,
  signIn,
}) => {
  const user = await seedUser({ workspace: "Laundry" });
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await expect(page.getByRole("heading", { level: 1, name: t("files", "bases.title") })).toBeVisible();
  await expect(page.getByText(t("files", "bases.empty.title"))).toBeVisible();

  await newBase(page, t, "Tasks");
  await newProperty(page, t, "Hours", t("files", "type.number"));
  const grid = page.getByRole("table");
  for (const [name, hours] of [
    ["Wash", "2"],
    ["Dry", "3,5"],
  ] as const) {
    await page.getByRole("button", { name: t("files", "row.new") }).click();
    const title = grid.getByRole("textbox", { name: cell(t, "Name", t("files", "row.untitled")) });
    await title.fill(name);
    await title.press("Enter");
    const time = grid.getByRole("textbox", { name: cell(t, "Hours", name) });
    await time.fill(hours);
    await time.press("Enter");
    // The field writes the number the way the interface language does.
    await expect(time).toHaveValue(new RegExp(`^${hours.replace(",", "[.,]")}$`));
  }

  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await newBase(page, t, "Projects");
  await newProperty(page, t, "Tasks", t("files", "type.relation"), async (dialog) => {
    await dialog
      .getByRole("combobox", { name: t("files", "property.relationTo") })
      .selectOption({ label: "Tasks" });
  });
  await newProperty(page, t, "Total hours", t("files", "type.rollup"), async (dialog) => {
    await dialog
      .getByRole("combobox", { name: t("files", "property.rollupRelation") })
      .selectOption({ label: "Tasks" });
    const target = dialog.getByRole("combobox", { name: t("files", "property.rollupProperty") });
    await expect(target.getByRole("option", { name: "Hours" })).toBeAttached();
    await target.selectOption({ label: "Hours" });
    await dialog
      .getByRole("combobox", { name: t("files", "property.rollupFunction") })
      .selectOption({ label: t("files", "rollup.sum") });
  });

  await page.getByRole("button", { name: t("files", "row.new") }).click();
  const title = grid.getByRole("textbox", { name: cell(t, "Name", t("files", "row.untitled")) });
  await title.fill("Home");
  await title.press("Enter");
  await grid.getByRole("button", { name: cell(t, "Tasks", "Home") }).click();
  const picker = page.getByRole("dialog", { name: cell(t, "Tasks", "Home") });
  const choices = picker.getByRole("list", { name: t("files", "cell.choices") });
  await choices.getByRole("checkbox", { name: "Wash" }).check();
  await choices.getByRole("checkbox", { name: "Dry" }).check();
  await picker.getByRole("button", { name: t("files", "cell.done") }).click();

  await expect(grid.getByRole("button", { name: cell(t, "Tasks", "Home") })).toHaveText(
    /Wash, Dry|Dry, Wash/,
  );
  // 2 + 3.5 hours, written the way the interface language writes numbers.
  await expect(grid.getByRole("cell").filter({ hasText: /^5[.,]5$/ })).toBeVisible();

  // The rollup follows the tasks: a change to one of them shows on the project.
  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await page.getByRole("link", { name: "Tasks" }).click();
  const wash = page.getByRole("table").getByRole("textbox", { name: cell(t, "Hours", "Wash") });
  await wash.fill("4");
  await wash.press("Enter");
  await expect(wash).toHaveValue("4");
  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await page.getByRole("link", { name: "Projects" }).click();
  await expect(
    page
      .getByRole("table")
      .getByRole("cell")
      .filter({ hasText: /^7[.,]5$/ }),
  ).toBeVisible();
});

/** The lowest contrast of these elements' text with the color behind it, as the browser worked both out. */
const lowestContrast = (elements: Element[]) => {
  const channels = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
  const light = (color: string) => {
    const [r = 0, g = 0, b = 0] = channels(color).map((each) => {
      const part = each / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrasts = elements.map((element) => {
    let box: Element | null = element;
    while (box !== null && channels(getComputedStyle(box).backgroundColor)[3] === 0) box = box.parentElement;
    const { color, fill } = getComputedStyle(element);
    const text = light(element instanceof SVGElement ? fill : color);
    const behind = light(getComputedStyle(box ?? document.body).backgroundColor);
    return (Math.max(text, behind) + 0.05) / (Math.min(text, behind) + 0.05);
  });
  return Math.min(...contrasts);
};

test("bases: a chart adds up every row, a form adds one, and a calendar shows a busy month whole", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const user = await seedUser({ workspace: "Harvest" });
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  // 230 rows: more than one answer of the server holds. The last is a range of its own.
  const rows = Array.from(
    { length: 229 },
    (_, n) => `Crate ${n},${n % 2 === 0 ? "Pears" : "Figs"},2,${month}-20,`,
  );
  const csv = ["Name,Fruit,Weight,Picked,Sold", ...rows, `Last crate,Figs,4,${month}-07,${month}-09`].join(
    "\n",
  );
  const api = await apiAs(user);
  const imported = await api.post(`/api/v1/workspaces/${user.workspace.id}/bases/import`, {
    data: { title: "Crates", csv },
  });
  expect(imported.ok()).toBe(true);
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases/${(await imported.json()).id}`);
  await expect(
    page.getByRole("button", { name: t("files", "base.rename", { title: "Crates" }) }),
  ).toBeVisible();
  const newView = async (type: "chart" | "form" | "calendar") => {
    await page.getByRole("button", { name: t("files", "view.new") }).click();
    await page.getByRole("button", { name: t("files", `view.type.${type}`), exact: true }).click();
  };

  const readsInBothThemes = async (texts: string[]) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const text of texts) {
        await expect(page.locator(text).first()).toBeVisible();
        expect(await page.locator(text).evaluateAll(lowestContrast)).toBeGreaterThanOrEqual(4.5);
      }
    }
  };

  // 115 crates of pears weigh 230; 114 of figs and the last one, 232.
  await newView("chart");
  const values = page.getByRole("list", { name: t("files", "chart.values") }).getByRole("listitem");
  await expect(values).toHaveText(["Pears: 115", "Figs: 115"]);
  await page.getByRole("button", { name: t("files", "panel.chart") }).click();
  await page
    .getByRole("combobox", { name: t("files", "chart.show") })
    .selectOption({ label: t("files", "chart.agg.sum") });
  await page.keyboard.press("Escape");
  await expect(values).toHaveText(["Pears: 230", "Figs: 232"]);
  await expect(page.locator(".recharts-bar-rectangle")).toHaveCount(2);
  await readsInBothThemes([".bases__chart tspan"]);

  await newView("form");
  const form = page.getByRole("form", { name: t("files", "view.type.form") });
  await form.getByRole("textbox", { name: "Name" }).fill("Late crate");
  await form.getByRole("combobox", { name: "Fruit" }).selectOption({ label: "Figs" });
  await form.getByRole("textbox", { name: "Weight" }).fill("1,5");
  await form.getByRole("button", { name: t("files", "form.send") }).click();
  await expect(form.getByRole("status")).toHaveText(t("files", "form.sent"));
  await page.getByRole("tab", { name: t("files", "view.type.chart"), exact: true }).click();
  await page.reload();
  await expect(values).toHaveText([/^Pears: 230$/, /^Figs: 233[.,]5$/]);

  await newView("calendar");
  await page.getByRole("button", { name: t("files", "panel.calendar"), exact: true }).click();
  await page.getByRole("combobox", { name: t("files", "calendar.end") }).selectOption({ label: "Sold" });
  await page.keyboard.press("Escape");
  const bar = page.getByRole("button", { name: "Last crate" });
  // The range covers its last day: its last bar ends where the 9th does.
  const ninth = page.locator(`td[data-date="${month}-09"]`);
  await expect
    .poll(async () => {
      const [end, day] = [await bar.last().boundingBox(), await ninth.boundingBox()];
      if (end === null || day === null) return Number.NaN;
      return Math.round(Math.abs(end.x + end.width - (day.x + day.width)) + (end.y > day.y ? 0 : 1000));
    })
    .toBeLessThan(8);
  await readsInBothThemes([
    ".fc-event-title",
    ".fc-day-other .fc-daygrid-day-number",
    ".fc-day-today .fc-daygrid-day-number",
  ]);
  await bar.first().click();
  const panel = page.getByRole("dialog", { name: t("files", "row.panel") });
  await expect(panel.getByRole("textbox", { name: t("files", "row.title") })).toHaveValue("Last crate");
});
