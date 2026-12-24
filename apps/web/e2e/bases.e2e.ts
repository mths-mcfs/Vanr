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

/** The base's view switch, whatever view is open. */
const viewSwitch = (page: Page, t: Text) => {
  const [prefix = ""] = t("files", "view.switch", { name: "\u0000" }).split("\u0000");
  return page.getByRole("button", { name: new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
};

/** Makes a new view of a type from the view switch. */
async function newView(page: Page, t: Text, type: "board" | "chart" | "form" | "calendar") {
  await viewSwitch(page, t).click();
  await page.getByRole("menuitem", { name: t("files", `view.type.${type}`), exact: true }).click();
}

/** Chooses an item of the base's "more" menu. */
async function fromMore(page: Page, t: Text, item: string) {
  await page.getByRole("button", { name: t("files", "bar.more") }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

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

async function readsInBothThemes(page: Page, texts: string[]) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const text of texts) {
      await expect(page.locator(text).first()).toBeVisible();
      expect(await page.locator(text).evaluateAll(lowestContrast)).toBeGreaterThanOrEqual(4.5);
    }
  }
}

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
  // 115 crates of pears weigh 230; 114 of figs and the last one, 232.
  await newView(page, t, "chart");
  const values = page.getByRole("list", { name: t("files", "chart.values") }).getByRole("listitem");
  await expect(values).toHaveText(["Pears: 115", "Figs: 115"]);
  await fromMore(page, t, t("files", "panel.chart"));
  await page
    .getByRole("combobox", { name: t("files", "chart.show") })
    .selectOption({ label: t("files", "chart.agg.sum") });
  await page.keyboard.press("Escape");
  await expect(values).toHaveText(["Pears: 230", "Figs: 232"]);
  await expect(page.locator(".recharts-bar-rectangle")).toHaveCount(2);
  await readsInBothThemes(page, [".bases__chart tspan"]);

  await newView(page, t, "form");
  const form = page.getByRole("form", { name: t("files", "view.type.form") });
  await form.getByRole("textbox", { name: "Name" }).fill("Late crate");
  await form.getByRole("combobox", { name: "Fruit" }).selectOption({ label: "Figs" });
  await form.getByRole("textbox", { name: "Weight" }).fill("1,5");
  await form.getByRole("button", { name: t("files", "form.send") }).click();
  await expect(form.getByRole("status")).toHaveText(t("files", "form.sent"));
  await viewSwitch(page, t).click();
  await page.getByRole("menuitemradio", { name: t("files", "view.type.chart"), exact: true }).click();
  await page.reload();
  await expect(values).toHaveText([/^Pears: 230$/, /^Figs: 233[.,]5$/]);

  await newView(page, t, "calendar");
  await fromMore(page, t, t("files", "panel.calendar"));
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
  await readsInBothThemes(page, [
    ".fc-event-title",
    ".fc-day-other .fc-daygrid-day-number",
    ".fc-day-today .fc-daygrid-day-number",
  ]);
  await bar.first().click();
  const panel = page.getByRole("dialog", { name: t("files", "row.panel") });
  await expect(panel.getByRole("textbox", { name: t("files", "row.title") })).toHaveValue("Last crate");
});

test("bases: 200 rows mount only the ones near the screen, and a draft stays while the person scrolls", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const user = await seedUser({ workspace: "Orchard" });
  const csv = ["Name,Stage,Hours", ...Array.from({ length: 200 }, (_, n) => `Tree ${n},Planted,${n}`)].join(
    "\n",
  );
  const api = await apiAs(user);
  const imported = await api.post(`/api/v1/workspaces/${user.workspace.id}/bases/import`, {
    data: { title: "Trees", csv },
  });
  expect(imported.ok()).toBe(true);
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases/${(await imported.json()).id}`);
  const grid = page.getByRole("table");
  const title = (n: number) => grid.getByRole("textbox", { name: cell(t, "Name", `Tree ${n}`), exact: true });
  await expect(title(0)).toBeVisible();
  await expect(grid).toHaveAttribute("aria-rowcount", "201");
  const lines = () => grid.locator("tr").count();
  expect(await lines()).toBeLessThan(80);

  await title(2).click();
  await page.keyboard.type(" (old)");
  const content = page.locator("#content");
  const widths = () => grid.locator("th").evaluateAll((heads) => heads.map((head) => head.clientWidth));
  const before = await widths();
  // A quick scroll to the end and back, a wheel's turn at a time.
  await content.hover();
  for (let turn = 0; turn < 12; turn++) {
    await page.mouse.wheel(0, 800);
    expect(await lines()).toBeLessThan(80);
  }
  await expect(title(199)).toBeInViewport();
  expect(await widths()).toEqual(before);
  await expect(title(0)).toHaveCount(0);
  await expect(grid.locator("tbody tr").last()).toBeInViewport();
  await page.keyboard.press("Enter");
  await title(199).fill("Last tree");
  await title(199).press("Enter");
  await page.reload();
  await expect(title(0)).toBeVisible();
  await expect(
    grid.getByRole("textbox", { name: cell(t, "Name", "Tree 2 (old)"), exact: true }),
  ).toBeVisible();

  // The keyboard goes past what is mounted: the focus always lands on a row that is on the screen.
  await title(5).focus();
  for (let presses = 0; presses < 120; presses++) await page.keyboard.press("Tab");
  const focused = page.locator(":focus");
  await expect(focused).toBeInViewport();
  expect(
    Number(await focused.locator("xpath=ancestor::tr").getAttribute("aria-rowindex")),
  ).toBeGreaterThanOrEqual(30);
});

test("bases: a card changes column and place, by the pointer and by the keyboard, and stays there", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const user = await seedUser({ workspace: "Bakery" });
  const stages = ["Mix,Waiting", "Knead,Waiting", "Proof,Waiting", "Bake,Ready", "Cool,Ready", "Order,Ready"];
  const api = await apiAs(user);
  const imported = await api.post(`/api/v1/workspaces/${user.workspace.id}/bases/import`, {
    data: { title: "Bread", csv: ["Name,Stage", ...stages].join("\n") },
  });
  expect(imported.ok()).toBe(true);
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases/${(await imported.json()).id}`);
  await newView(page, t, "board");
  const column = (name: string) => page.getByRole("region", { name, exact: true });
  const cards = (name: string) => column(name).locator(".bases__card-title");
  await expect(cards("Waiting")).toHaveText(["Mix", "Knead", "Proof"]);
  await expect(cards("Ready")).toHaveText(["Bake", "Cool", "Order"]);

  /** Drags a card by its title and leaves it just under the middle of another. */
  const drag = async (card: string, onto: string) => {
    const at = async (name: string) => {
      const box = await page.getByRole("listitem").filter({ hasText: name }).first().boundingBox();
      if (box === null) throw new Error(`${name} is not on the screen`);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const from = await at(card);
    await page.mouse.move(from.x - 60, from.y - 30);
    await page.mouse.down();
    const to = await at(onto);
    await page.mouse.move(to.x, to.y, { steps: 12 });
    // The cards there made room for it: the other one's middle is where it is now.
    const made = await at(onto);
    await page.mouse.move(made.x, made.y + 10, { steps: 6 });
    const saved = page.waitForResponse((answer) => answer.request().method() === "PATCH" && answer.ok());
    await page.mouse.up();
    await saved;
  };
  await drag("Mix", "Bake");
  await expect(cards("Waiting")).toHaveText(["Knead", "Proof"]);
  await expect(cards("Ready")).toHaveText(["Bake", "Mix", "Cool", "Order"]);
  // The drag didn't count as a click on the title.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await drag("Bake", "Cool");
  await expect(cards("Ready")).toHaveText(["Mix", "Cool", "Bake", "Order"]);

  // Escape puts a card being dragged back, and an empty column takes one.
  const none = t("files", "board.none", { prop: "Stage" });
  const over = await column(none).boundingBox();
  const card = await page.getByRole("button", { name: "Knead", exact: true }).boundingBox();
  if (over === null || card === null) throw new Error("the board is not on the screen");
  for (const end of ["Escape", "drop"]) {
    await page.mouse.move(card.x + 5, card.y + 5);
    await page.mouse.down();
    await page.mouse.move(over.x + over.width / 2, over.y + 60, { steps: 12 });
    // While it moves, the card is there twice: under the pointer, and as the room kept for it.
    await expect(cards(none).first()).toHaveText("Knead");
    if (end === "Escape") await page.keyboard.press("Escape");
    await page.mouse.up();
    if (end === "Escape") await expect(cards("Waiting")).toHaveText(["Knead", "Proof"]);
    else await expect(cards(none)).toHaveText(["Knead"]);
  }
  await expect(cards("Waiting")).toHaveText(["Proof"]);

  // Let go on the page's title, away from every column, a card is back too, and nothing is sent.
  const writes: string[] = [];
  page.on("request", (request) => request.method() === "PATCH" && writes.push(request.url()));
  await page.getByRole("button", { name: "Order", exact: true }).hover();
  await page.mouse.down();
  await page.getByRole("button", { name: "Cool", exact: true }).hover();
  await page.getByRole("heading", { level: 1 }).hover();
  await page.mouse.up();
  await expect(cards("Ready")).toHaveText(["Mix", "Cool", "Bake", "Order"]);
  expect(writes).toEqual([]);

  const grip = (title: string) => page.getByRole("button", { name: t("files", "board.grip", { title }) });
  const putDown = async (title: string, keys: string[]) => {
    await grip(title).focus();
    const saved = page.waitForResponse((answer) => answer.request().method() === "PATCH" && answer.ok());
    for (const key of ["Space", ...keys, "Space"]) await page.keyboard.press(key);
    await saved;
    await expect(grip(title)).toBeFocused();
  };
  await putDown("Order", ["ArrowUp", "ArrowUp"]);
  await expect(cards("Ready")).toHaveText(["Mix", "Order", "Cool", "Bake"]);
  await putDown("Proof", ["ArrowRight", "ArrowDown"]);
  await expect(cards("Ready")).toHaveText(["Mix", "Proof", "Order", "Cool", "Bake"]);

  await page.reload();
  await expect(cards(none)).toHaveText(["Knead"]);
  await expect(cards("Waiting")).toHaveCount(0);
  await expect(cards("Ready")).toHaveText(["Mix", "Proof", "Order", "Cool", "Bake"]);
  await readsInBothThemes(page, [".bases__card-title", ".bases__grip"]);
});

test("bases: a formula's error is underlined where it is, and a completion fixes it", async ({
  page,
  t,
  seedUser,
  signIn,
  apiAs,
}) => {
  const user = await seedUser({ workspace: "Foundry" });
  const api = await apiAs(user);
  const imported = await api.post(`/api/v1/workspaces/${user.workspace.id}/bases/import`, {
    data: { title: "Casts", csv: "Name,Weight\nBell,12.5" },
  });
  expect(imported.ok()).toBe(true);
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases/${(await imported.json()).id}`);
  await newProperty(page, t, "Rounded", t("files", "type.formula"), async (dialog) => {
    const formula = dialog.getByRole("textbox", { name: t("files", "formula.label") });
    await formula.click();
    await page.keyboard.type("1 + # 2");
    await expect(dialog.locator(".cm-lintRange-error")).toHaveText("#");
    await dialog.locator(".cm-lintRange-error").hover();
    await expect(dialog.locator(".cm-diagnostic")).toHaveText(t("files", "formula.error.unexpected_char"));
    await readsInBothThemes(page, [".cm-diagnostic", ".cm-lintRange-error"]);

    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("rou");
    const offered = dialog.getByRole("option").filter({ hasText: /^round/ });
    await expect(offered.first()).toBeVisible();
    await readsInBothThemes(page, [
      "li[aria-selected] .cm-completionLabel",
      "li[aria-selected] .cm-completionDetail",
    ]);
    await page.keyboard.press("Enter");
    await page.keyboard.type('prop("Wei');
    // By the pointer this time: the keyboard took the other one.
    await dialog.getByRole("option", { name: /^Weight/ }).click();
    await page.keyboard.type(")");
    await expect(formula).toHaveText('round(prop("Weight"))');
    await expect(dialog.locator(".cm-lintRange-error")).toHaveCount(0);
    const font = await formula.evaluate((element) => getComputedStyle(element).fontFamily);
    expect(font).toContain("JetBrains Mono");
  });
  await expect(page.getByRole("table").getByRole("cell", { name: "13", exact: true })).toBeVisible();
});

test("bases: import a CSV and edit its rows through a linked view", async ({ page, t, seedUser, signIn }) => {
  const user = await seedUser({ workspace: "Parts Shop" });
  await signIn(user);
  await page.goto(`/workspace/${user.workspace.id}/bases`);

  await page.getByTestId("bases-import").setInputFiles({
    name: "Parts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Name,Hours,Status\nFrame,4,Open\nHinge,6,Done\n"),
  });
  await expect(
    page.getByRole("button", { name: t("files", "base.rename", { title: "Parts" }) }),
  ).toBeVisible();
  const grid = page.getByRole("table");
  await expect(grid.getByRole("textbox", { name: cell(t, "Hours", "Frame") })).toHaveValue("4");
  await expect(grid.getByRole("textbox", { name: cell(t, "Hours", "Hinge") })).toHaveValue("6");

  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await fromMore(page, t, t("files", "bases.linked"));
  const dialog = page.getByRole("dialog", { name: t("files", "bases.linked") });
  await dialog
    .getByRole("combobox", { name: t("files", "bases.linkedSource") })
    .selectOption({ label: "Parts" });
  await dialog.getByRole("textbox", { name: t("files", "bases.name") }).fill("Parts Mirror");
  await dialog.getByRole("button", { name: t("files", "bases.create") }).click();

  await expect(
    page.getByRole("button", { name: t("files", "base.rename", { title: "Parts Mirror" }) }),
  ).toBeVisible();
  await expect(page.getByText(t("files", "base.linkedNote"))).toBeVisible();
  const frameHours = grid.getByRole("textbox", { name: cell(t, "Hours", "Frame") });
  await expect(frameHours).toHaveValue("4");
  await frameHours.fill("8");
  await frameHours.press("Enter");
  await expect(frameHours).toHaveValue("8");

  await page.goto(`/workspace/${user.workspace.id}/bases`);
  await page.getByRole("link", { name: "Parts", exact: true }).click();
  await expect(page.getByRole("table").getByRole("textbox", { name: cell(t, "Hours", "Frame") })).toHaveValue(
    "8",
  );
});
