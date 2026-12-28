import type { APIRequestContext, Page } from "@playwright/test";
import { expect, type Text, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

const SECTOR = "Fulfilment";
const PROCESS = "Open orders follow-up";
const ROUTINE = "Orders on new rows";
const REASON = "Carrier outage";
const DESCRIPTION = "Look up the open orders, then wait 2 hours, then create a task for the team";
const DRAFTED = ["Look up the open orders", "Wait 2 hours", "Create a task for the team"] as const;
const RENAMED = "Review the open orders";
const RECODED = "Hold for 2 hours";

async function idIn(page: Page, segment: string): Promise<string> {
  const pattern = new RegExp(`/${segment}/([^/?#]+)$`);
  await page.waitForURL(pattern);
  return pattern.exec(new URL(page.url()).pathname)?.[1] ?? "";
}

type Spec = { steps: { id: string; title: string }[] } & Record<string, unknown>;

async function draftSpecOf(api: APIRequestContext, base: string, processId: string): Promise<Spec> {
  const answer = await api.get(`${base}/processes/${processId}`);
  expect(answer.ok()).toBe(true);
  return ((await answer.json()) as { process: { draftSpec: Spec } }).process.draftSpec;
}

const stepRow = (page: Page, t: Text, title: string) =>
  page
    .getByRole("list", { name: t("processes", "doc.steps.list") })
    .getByRole("link")
    .filter({ has: page.getByText(title, { exact: true }) });
const backToProcess = (page: Page, t: Text) =>
  page.getByRole("link", { name: t("processes", "process.back", { name: PROCESS }) });
const toolbar = (page: Page, t: Text) =>
  page.getByRole("toolbar", { name: t("processes", "process.actions") });
async function moreActions(page: Page, t: Text) {
  await toolbar(page, t)
    .getByRole("button", { name: t("processes", "process.more") })
    .click();
  return page.getByRole("menu");
}
const mode = (page: Page, t: Text, view: "document" | "flow" | "code") =>
  page
    .getByRole("group", { name: t("processes", "mode.label") })
    .getByRole("button", { name: t("processes", `mode.${view}`) });

test.describe("processes, routines and the sector kill switch", () => {
  test.setTimeout(120_000);

  test("a process drafted from words is edited in three views, dry run, published, bound to a routine, and held by its sector's kill switch", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Process Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const home = `/workspace/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    await principalAgent(api, owner, { channelIds: [general] });
    await signIn(owner);

    await page.goto(`${home}/sectors`);
    await page.getByRole("button", { name: t("sectors", "list.create") }).click();
    const create = page.getByRole("group", { name: t("sectors", "create.title") });
    await create.getByRole("textbox", { name: t("sectors", "field.name"), exact: true }).fill(SECTOR);
    await create
      .getByRole("textbox", { name: t("sectors", "field.description") })
      .fill("Orders out the door.");
    await create.getByRole("button", { name: t("sectors", "create.submit") }).click();
    await expect(
      page.getByText(t("sectors", "create.done", { name: SECTOR }), { exact: true }),
    ).toBeVisible();
    const sectorId = await idIn(page, "sectors");
    await expect(page.getByRole("heading", { level: 1, name: SECTOR })).toBeVisible();
    await page.goto(`${home}/sectors`);
    await expect(
      page
        .getByRole("list", { name: t("shell", "route.sectors") })
        .getByRole("link", { name: new RegExp(SECTOR) }),
    ).toBeVisible();

    await page.goto(`${home}/processes`);
    await page
      .getByRole("button", { name: t("processes", "list.new") })
      .first()
      .click();
    await page.getByRole("combobox", { name: t("processes", "new.sector") }).click();
    await page.getByRole("option", { name: SECTOR, exact: true }).click();
    await page.getByRole("textbox", { name: t("processes", "new.name"), exact: true }).fill(PROCESS);
    await page.getByRole("textbox", { name: t("processes", "drafter.description") }).fill(DESCRIPTION);
    await page.getByRole("button", { name: t("processes", "drafter.run") }).click();
    const draft = page.getByRole("region", { name: t("processes", "drafter.result") });
    const drafted = draft.getByRole("list", { name: t("processes", "drafter.steps") }).getByRole("listitem");
    await expect(drafted).toHaveCount(DRAFTED.length);
    for (const [index, title] of DRAFTED.entries()) await expect(drafted.nth(index)).toContainText(title);
    await expect(draft.getByText(t("processes", "drafter.ready"), { exact: true })).toBeVisible();
    await draft.getByRole("button", { name: t("processes", "new.keepDraft") }).click();
    const processId = await idIn(page, "processes");

    await expect(page.getByRole("heading", { level: 1, name: PROCESS })).toBeVisible();
    await expect(mode(page, t, "document")).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("combobox", { name: t("processes", "doc.trigger.kind", { n: 1 }) }),
    ).toHaveValue("manual");
    for (const title of DRAFTED) await expect(stepRow(page, t, title)).toBeVisible();
    await expect(page.getByText(t("processes", "ready.yes"), { exact: true })).toBeVisible();

    await stepRow(page, t, DRAFTED[0]).click();
    await page
      .getByRole("region", { name: DRAFTED[0], exact: true })
      .getByRole("textbox", { name: t("processes", "doc.step.title"), exact: true })
      .fill(RENAMED);
    await expect(page.getByRole("region", { name: RENAMED, exact: true })).toBeVisible();
    await backToProcess(page, t).click();
    await expect(stepRow(page, t, RENAMED)).toBeVisible();

    await mode(page, t, "flow").click();
    const canvas = page.getByRole("region", { name: t("processes", "flow.label") });
    const nodes = canvas.locator(".react-flow__node");
    await expect(nodes).toHaveCount(DRAFTED.length);
    await expect(nodes.filter({ hasText: RENAMED })).toBeVisible();
    await expect(nodes.filter({ hasText: DRAFTED[0] })).toHaveCount(0);

    await mode(page, t, "code").click();
    const code = page.getByRole("textbox", { name: t("processes", "code.label") });
    await expect(code).toContainText(`"title": "${RENAMED}"`);
    const saved = await draftSpecOf(api, base, processId);
    const recoded: Spec = {
      ...saved,
      steps: saved.steps.map((step, index) =>
        index === 0 ? { ...step, title: RENAMED } : index === 1 ? { ...step, title: RECODED } : step,
      ),
    };
    await code.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(JSON.stringify(recoded));
    await expect(code).toContainText(`"title":"${RECODED}"`);
    await expect(page.getByText(t("processes", "code.clean"), { exact: true })).toBeVisible();

    await mode(page, t, "document").click();
    for (const title of [RENAMED, RECODED, DRAFTED[2]]) await expect(stepRow(page, t, title)).toBeVisible();
    await expect(stepRow(page, t, DRAFTED[1])).toHaveCount(0);

    await (await moreActions(page, t))
      .getByRole("menuitem", { name: t("processes", "process.save") })
      .click();
    await expect(page.getByText(t("processes", "save.done"), { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await draftSpecOf(api, base, processId)).steps.map((step) => step.title))
      .toEqual([RENAMED, RECODED, DRAFTED[2]]);
    await page.reload();
    for (const title of [RENAMED, RECODED, DRAFTED[2]]) await expect(stepRow(page, t, title)).toBeVisible();

    await page.getByRole("link", { name: new RegExp(`^${t("processes", "sim.title")}`) }).click();
    const dryRun = page.getByRole("region", { name: t("processes", "sim.title"), exact: true });
    await dryRun.getByRole("button", { name: t("processes", "sim.run") }).click();
    const result = dryRun.getByRole("region", { name: t("processes", "sim.result") });
    await expect(result.getByText(t("processes", "sim.status.succeeded"), { exact: true })).toBeVisible();
    await expect(result.getByText(t("processes", "sim.nothingWritten"), { exact: true })).toBeVisible();
    await expect(
      result.getByRole("list", { name: t("processes", "sim.trace") }).getByRole("listitem"),
    ).toHaveCount(DRAFTED.length);
    const write = result
      .getByRole("table", { name: t("processes", "sim.wouldDo") })
      .getByRole("row")
      .filter({ hasText: DRAFTED[2] });
    await expect(write).toHaveCount(1);
    await expect(write.getByText("workspace.issue.create", { exact: true })).toBeVisible();
    await backToProcess(page, t).click();
    await expect(dryRun).toHaveCount(0);
    const { runs } = (await (await api.get(`${base}/processes/${processId}/runs`)).json()) as {
      runs: unknown[];
    };
    expect(runs).toEqual([]);

    await toolbar(page, t)
      .getByRole("button", { name: t("processes", "process.publish") })
      .click();
    const publishing = page.getByRole("dialog", { name: t("processes", "publish.title", { n: 1 }) });
    await publishing.getByRole("button", { name: t("processes", "publish.confirm") }).click();
    await expect(page.getByText(t("processes", "publish.done", { n: 1 }), { exact: true })).toBeVisible();
    await expect(page.getByText(t("processes", "state.active"), { exact: true })).toBeVisible();
    await expect(page.getByText(t("processes", "life.versions", { n: 1 }), { exact: true })).toBeVisible();
    const versionAnswer = await api.get(`${base}/processes/${processId}/versions/1`);
    expect(versionAnswer.ok()).toBe(true);
    const { version } = (await versionAnswer.json()) as { version: { spec: Spec } };
    expect(version.spec.steps.map((step) => step.title)).toEqual([RENAMED, RECODED, DRAFTED[2]]);
    await page.reload();
    for (const title of [RENAMED, RECODED, DRAFTED[2]]) await expect(stepRow(page, t, title)).toBeVisible();
    await expect(stepRow(page, t, DRAFTED[0])).toHaveCount(0);
    await expect(stepRow(page, t, DRAFTED[1])).toHaveCount(0);

    await page.goto(`${home}/routines`);
    await page
      .getByRole("button", { name: t("work", "recur.new") })
      .first()
      .click();
    const routineForm = page.getByRole("form", { name: t("work", "recur.new") });
    await routineForm.getByRole("textbox", { name: t("work", "recur.form.name"), exact: true }).fill(ROUTINE);
    await routineForm
      .getByRole("textbox", { name: t("work", "recur.form.instruction") })
      .fill("Follow up the orders of the new row.");
    await routineForm
      .getByRole("combobox", { name: t("work", "recur.form.triggerKind"), exact: true })
      .click();
    await page.getByRole("option", { name: t("work", "recur.form.trigger.domain"), exact: true }).click();
    await routineForm.getByRole("combobox", { name: t("work", "recur.form.domainEvent") }).click();
    await page.getByRole("option", { name: t("work", "recur.domain.base.row_created"), exact: true }).click();
    await routineForm.getByRole("combobox", { name: t("work", "recur.form.target") }).click();
    await page.getByRole("option", { name: t("work", "recur.form.process"), exact: true }).click();
    await routineForm.getByRole("combobox", { name: t("work", "recur.form.process"), exact: true }).click();
    await page
      .getByRole("option", {
        name: t("work", "recur.form.processOption", {
          name: PROCESS,
          sector: SECTOR,
          status: t("work", "recur.process.status.active"),
        }),
        exact: true,
      })
      .click();
    await routineForm.getByRole("button", { name: t("work", "recur.form.create") }).click();
    await expect(
      page.getByText(t("work", "recur.form.created", { name: ROUTINE }), { exact: true }),
    ).toBeVisible();

    await page.reload();
    const routine = page.getByRole("region", { name: ROUTINE });
    await expect(
      routine.getByText(
        t("work", "recur.sentenceWhere", {
          where: t("work", "recur.where.processNamed", { process: PROCESS }),
        }),
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      routine
        .getByRole("group", { name: t("work", "recur.schedule") })
        .getByText(t("work", "recur.when.event", { event: t("work", "recur.domain.base.row_created") }), {
          exact: true,
        }),
    ).toBeVisible();
    const { routines } = (await (await api.get(`${base}/routines`)).json()) as {
      routines: {
        name: string;
        sectorId: string | null;
        target: { kind: string; processId?: string };
        triggers: { kind: string; event?: string }[];
      }[];
    };
    expect(routines.find((each) => each.name === ROUTINE)).toMatchObject({
      sectorId,
      target: { kind: "process", processId },
      triggers: [{ kind: "event", event: "base.row_created" }],
    });

    const sectorPage = `${home}/sectors/${sectorId}`;
    const running = t("sectors", "switch.running");
    const held = t("sectors", "switch.paused");
    const toggle = page.getByRole("switch", { name: new RegExp(`^(${running}|${held})$`) });
    await page.goto(sectorPage);
    await expect(toggle).toBeChecked();
    await toggle.click();
    const pausing = page.getByRole("dialog", { name: t("sectors", "pause.title", { name: SECTOR }) });
    await pausing.getByRole("textbox", { name: t("sectors", "pause.reason") }).fill(REASON);
    await pausing.getByRole("button", { name: t("sectors", "pause.submit") }).click();
    await expect(pausing).toHaveCount(0);
    await expect(toggle).not.toBeChecked();
    await expect(page.getByText(REASON, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("switch", { name: held, exact: true })).toBeVisible();
    await expect(page.getByRole("switch", { name: running, exact: true })).toHaveCount(0);

    await page.goto(`${home}/sectors`);
    await expect(
      page
        .getByRole("list", { name: t("shell", "route.sectors") })
        .getByRole("link", { name: new RegExp(SECTOR) })
        .getByText(t("sectors", "list.paused"), { exact: true }),
    ).toBeVisible();

    await page.goto(`${home}/processes/${processId}`);
    await expect(
      page.getByText(t("processes", "process.sectorPaused", { sector: SECTOR }), { exact: true }),
    ).toBeVisible();
    await expect(
      (await moreActions(page, t)).getByRole("menuitem", { name: t("processes", "process.start") }),
    ).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    const refused = await api.post(`${base}/processes/${processId}/runs`, { data: {} });
    expect(refused.status()).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("process.sector_paused");

    await page.goto(sectorPage);
    await toggle.click();
    const resuming = page.getByRole("alertdialog", { name: t("sectors", "resume.title", { name: SECTOR }) });
    await resuming.getByRole("button", { name: t("sectors", "resume.submit") }).click();
    await expect(toggle).toBeChecked();
    await expect(page.getByRole("switch", { name: held, exact: true })).toHaveCount(0);
    await expect(page.getByRole("switch", { name: running, exact: true })).toBeVisible();

    await page.goto(`${home}/processes/${processId}`);
    await expect(
      page
        .getByRole("link")
        .filter({ hasText: t("processes", "identity.sector") })
        .filter({ hasText: SECTOR }),
    ).toBeVisible();
    await expect(
      (await moreActions(page, t)).getByRole("menuitem", { name: t("processes", "process.start") }),
    ).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(
      page.getByText(t("processes", "process.sectorPaused", { sector: SECTOR }), { exact: true }),
    ).toHaveCount(0);
    const accepted = await api.post(`${base}/processes/${processId}/runs`, { data: {} });
    expect(accepted.status()).toBe(201);
  });

  test("a sector's concurrency cap and a parallel map fan_out process run and show each subagent's result", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const FANOUT_SECTOR = "Catalog";
    const FANOUT_PROCESS = "Batch item review";
    const FANOUT_STEP = "Review items";

    const owner = await seedUser({ workspace: "Fan-Out Journey" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const home = `/workspace/${owner.workspace.id}`;
    const createdSector = await api.post(`${base}/sectors`, {
      data: { name: FANOUT_SECTOR, description: "Parallel catalog checks." },
    });
    expect(createdSector.status()).toBe(201);
    const { sector } = (await createdSector.json()) as { sector: { id: string } };
    await signIn(owner);

    await page.goto(`${home}/sectors/${sector.id}`);
    await page
      .getByRole("main")
      .getByRole("link", { name: t("sectors", "settings.title") })
      .click();
    const profileForm = page.getByRole("form", { name: t("sectors", "profile.title") });
    const concurrencyField = profileForm.getByRole("textbox", {
      name: t("sectors", "profile.maxConcurrency"),
    });
    await concurrencyField.fill("4");
    await profileForm.getByRole("button", { name: t("sectors", "profile.save") }).click();
    await expect(page.getByText(t("sectors", "profile.saved"), { exact: true })).toBeVisible();
    await page.reload();
    await expect(
      page
        .getByRole("form", { name: t("sectors", "profile.title") })
        .getByRole("textbox", { name: t("sectors", "profile.maxConcurrency") }),
    ).toHaveValue("4");
    const sectorAfter = await api.get(`${base}/sectors/${sector.id}`);
    expect(sectorAfter.ok()).toBe(true);
    expect(
      ((await sectorAfter.json()) as { sector: { executionProfile: { maxConcurrency?: number } } }).sector
        .executionProfile.maxConcurrency,
    ).toBe(4);

    await page.goto(`${home}/processes`);
    await page
      .getByRole("button", { name: t("processes", "list.new") })
      .first()
      .click();
    await page.getByRole("combobox", { name: t("processes", "new.sector") }).click();
    await page.getByRole("option", { name: FANOUT_SECTOR, exact: true }).click();
    await page.getByRole("textbox", { name: t("processes", "new.name"), exact: true }).fill(FANOUT_PROCESS);
    await page.getByRole("button", { name: t("processes", "new.create") }).click();
    const processId = await idIn(page, "processes");
    await expect(page.getByRole("heading", { level: 1, name: FANOUT_PROCESS })).toBeVisible();

    await page.getByRole("combobox", { name: t("processes", "doc.addKind") }).selectOption("fan_out");
    await page.getByRole("button", { name: t("processes", "doc.addStep") }).click();
    await stepRow(page, t, t("processes", "kind.fan_out")).click();
    const stepRegion = page.getByRole("region", { name: t("processes", "kind.fan_out"), exact: true });
    await stepRegion
      .getByRole("textbox", { name: t("processes", "doc.step.title"), exact: true })
      .fill(FANOUT_STEP);
    const namedStep = page.getByRole("region", { name: FANOUT_STEP, exact: true });
    await expect(
      namedStep.getByRole("combobox", { name: t("processes", "field.fanOutMode"), exact: true }),
    ).toHaveValue("map");
    await namedStep.getByRole("textbox", { name: t("processes", "field.itemsPath") }).fill("input.items");
    await namedStep
      .getByRole("textbox", { name: t("processes", "field.instructions"), exact: true })
      .fill("Review this catalog item.");
    await namedStep.getByRole("spinbutton", { name: t("processes", "field.maxConcurrency") }).fill("2");
    await page.getByRole("link", { name: t("processes", "process.back", { name: FANOUT_PROCESS }) }).click();

    await mode(page, t, "flow").click();
    const canvas = page.getByRole("region", { name: t("processes", "flow.label") });
    await expect(canvas.locator('.work-graph__node[data-tone="violet"]')).toContainText(FANOUT_STEP);
    await mode(page, t, "document").click();

    await (await moreActions(page, t))
      .getByRole("menuitem", { name: t("processes", "process.save") })
      .click();
    await expect(page.getByText(t("processes", "save.done"), { exact: true })).toBeVisible();

    await toolbar(page, t)
      .getByRole("button", { name: t("processes", "process.publish") })
      .click();
    const publishing = page.getByRole("dialog", { name: t("processes", "publish.title", { n: 1 }) });
    await publishing.getByRole("button", { name: t("processes", "publish.confirm") }).click();
    await expect(page.getByText(t("processes", "publish.done", { n: 1 }), { exact: true })).toBeVisible();
    await expect(
      toolbar(page, t).getByRole("button", { name: t("processes", "process.publish") }),
    ).toHaveCount(0);

    await (await moreActions(page, t))
      .getByRole("menuitem", { name: t("processes", "process.start") })
      .click();
    const startDialog = page.getByRole("dialog", { name: t("processes", "start.title") });
    await startDialog
      .getByRole("textbox", { name: t("processes", "start.input") })
      .fill(JSON.stringify({ items: [{ id: "Alpha" }, { id: "Beta" }] }));
    await startDialog.getByRole("button", { name: t("processes", "start.confirm") }).click();
    const runId = await idIn(page, "runs");

    await expect
      .poll(
        async () => {
          const answer = await api.get(`${base}/processes/${processId}/runs/${runId}`);
          expect(answer.ok()).toBe(true);
          const { run } = (await answer.json()) as { run: { status: string; error: string | null } };
          if (run.status === "failed") throw new Error(`Fan-out run failed: ${run.error ?? "unknown"}`);
          return run.status;
        },
        { timeout: 30_000 },
      )
      .toBe("succeeded");

    await page.reload();
    const stepButton = page.getByRole("button", { name: new RegExp(FANOUT_STEP) });
    await expect(stepButton).toContainText(t("processes", "run.fanOut.counts", { succeeded: 2, total: 2 }));
    const breakdown = page.getByRole("group", {
      name: t("processes", "run.fanOut.title", { step: FANOUT_STEP }),
    });
    await expect(breakdown).toContainText(t("processes", "run.fanOut.mode.map"));
    await expect(breakdown).toContainText(
      t("processes", "run.fanOut.summaryCounts", { succeeded: 2, failed: 0, total: 2 }),
    );
    const items = breakdown
      .getByRole("list", { name: t("processes", "run.fanOut.items") })
      .getByRole("listitem");
    await expect(items).toHaveCount(2);
    await expect(items.filter({ hasText: "Alpha" })).toContainText(
      t("processes", "run.fanOut.item.succeeded"),
    );
    await expect(items.filter({ hasText: "Beta" })).toContainText(
      t("processes", "run.fanOut.item.succeeded"),
    );

    // Step drawer must never leak internal `_risk` or `_progress`.
    await stepButton.click();
    const drawer = page.getByRole("dialog", {
      name: t("processes", "run.step.drawer", { step: FANOUT_STEP }),
    });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("figure")).not.toContainText("_risk");
    await expect(drawer.getByRole("figure")).not.toContainText("_progress");
  });
});
