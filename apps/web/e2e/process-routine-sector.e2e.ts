// A process from words to a routine, under its sector's kill switch, end to end against the real server. The
// owner makes a sector in the hub and sees it on the home's pulse, then drafts a process from plain words (the
// server's deterministic reader: no model is wired to the drafter). The draft is edited in the document view,
// seen on the flow canvas, edited again as code, and both edits come back to the document, survive a save and a
// reload. A dry run shows the steps and the write the preview reports, without starting a process run.
// Published as version 1 (preserving both edits), the process is bound to a new routine on a domain event.
// Paused with a reason, the sector shows it held in its own page, the hub and the home, and its process can't
// start a run; resumed, it accepts runs again.
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, type Text, test } from "./fixtures.ts";
import { principalAgent } from "./helpers.ts";

const SECTOR = "Fulfilment";
const PROCESS = "Open orders follow-up";
const ROUTINE = "Orders on new rows";
const REASON = "Carrier outage";
const DESCRIPTION = "Look up the open orders, then wait 2 hours, then create a task for the team";
// The steps the reader drafts from DESCRIPTION, one per clause, and the titles the edits give two of them.
const DRAFTED = ["Look up the open orders", "Wait 2 hours", "Create a task for the team"] as const;
const RENAMED = "Review the open orders";
const RECODED = "Hold for 2 hours";

/** The id at the end of the page's address, once it is `/<segment>/<id>`. */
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

/** A step's row in the document's list of steps; it opens the step on its own. */
const stepRow = (page: Page, t: Text, title: string) =>
  page
    .getByRole("list", { name: t("processes", "doc.steps.list") })
    .getByRole("link")
    .filter({ has: page.getByText(title, { exact: true }) });
const backToProcess = (page: Page, t: Text) =>
  page.getByRole("link", { name: t("processes", "process.back", { name: PROCESS }) });
const toolbar = (page: Page, t: Text) =>
  page.getByRole("toolbar", { name: t("processes", "process.actions") });
/** Opens the process's "more" menu, which holds every action but publishing. */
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
  // Three editor views, a dry run, a routine and two kill switch flips across four screens.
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
    // The routine's form asks for an agent; the workspace's Principal Agent will do.
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    await principalAgent(api, owner, { channelIds: [general] });
    await signIn(owner);

    // 1. A sector made in the hub opens on its own page, and shows in the hub and on the home's pulse.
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
    await page.goto(home);
    await expect(
      page.getByRole("link", { name: t("shell", "home.sectors.runningOne", { name: SECTOR }) }),
    ).toBeVisible();

    // 2. A process drafted from plain words in that sector: the draft's steps show before it is kept.
    await page.goto(`${home}/processes`);
    await page
      .getByRole("button", { name: t("processes", "list.new") })
      .first()
      .click();
    const making = page.getByRole("dialog", { name: t("processes", "new.title") });
    await making
      .getByRole("combobox", { name: t("processes", "new.sector") })
      .selectOption({ label: SECTOR });
    await making.getByRole("textbox", { name: t("processes", "new.name"), exact: true }).fill(PROCESS);
    await making.getByRole("tab", { name: t("processes", "new.way.words") }).click();
    await making.getByRole("textbox", { name: t("processes", "drafter.description") }).fill(DESCRIPTION);
    await making.getByRole("button", { name: t("processes", "drafter.run") }).click();
    const draft = making.getByRole("region", { name: t("processes", "drafter.result") });
    const drafted = draft.getByRole("list", { name: t("processes", "drafter.steps") }).getByRole("listitem");
    await expect(drafted).toHaveCount(DRAFTED.length);
    for (const [index, title] of DRAFTED.entries()) await expect(drafted.nth(index)).toContainText(title);
    await expect(draft.getByText(t("processes", "drafter.ready"), { exact: true })).toBeVisible();
    await draft.getByRole("button", { name: t("processes", "new.keepDraft") }).click();
    const processId = await idIn(page, "processes");

    // The editor opens on the document: the trigger the words gave and one row per step.
    await expect(page.getByRole("heading", { level: 1, name: PROCESS })).toBeVisible();
    await expect(mode(page, t, "document")).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("combobox", { name: t("processes", "doc.trigger.kind", { n: 1 }) }),
    ).toHaveValue("manual");
    for (const title of DRAFTED) await expect(stepRow(page, t, title)).toBeVisible();
    await expect(page.getByText(t("processes", "ready.yes"), { exact: true })).toBeVisible();

    // 3. Document → Flow → Code → Document over one spec: an edit in the document shows on the canvas and in
    // the code, and an edit in the code comes back to the document.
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
    // The working copy is the saved draft with the document's edit: the code says so, with the second step
    // renamed too, on one line so the editor takes it as typed.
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

    // Saved, both edits are the server's draft and survive a reload.
    await (await moreActions(page, t))
      .getByRole("menuitem", { name: t("processes", "process.save") })
      .click();
    await expect(page.getByText(t("processes", "save.done"), { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await draftSpecOf(api, base, processId)).steps.map((step) => step.title))
      .toEqual([RENAMED, RECODED, DRAFTED[2]]);
    await page.reload();
    for (const title of [RENAMED, RECODED, DRAFTED[2]]) await expect(stepRow(page, t, title)).toBeVisible();

    // 4. The dry run walks the draft: every step would finish, the preview lists the write, and no run starts.
    // It is a sub-view of the process, opened from its row and left by the link back.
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

    // 5. Published as version 1 (with both edits persisted in the published snapshot), the process is bound to a
    // new routine triggered by a Base row event.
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

    // The new routine opens, and stays bound to the process after a reload, on the server as on the page.
    await page.reload();
    const routine = page.getByRole("region", { name: ROUTINE });
    // A workspace event doesn't fit the sentence under the name: it says what the routine starts.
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

    // 6. The kill switch pauses the sector with a reason: its page, the hub and the home say it is held, and
    // its process can't start a run.
    const sectorPage = `${home}/sectors/${sectorId}`;
    const killSwitch = page.getByRole("region", { name: t("sectors", "killSwitch.title") });
    const toggle = killSwitch.getByRole("switch", {
      name: t("sectors", "killSwitch.label", { name: SECTOR }),
    });
    const sectorHead = page
      .locator("header")
      .filter({ has: page.getByRole("heading", { level: 1, name: SECTOR }) });
    await page.goto(sectorPage);
    await expect(toggle).toBeChecked();
    await toggle.click();
    const pausing = page.getByRole("dialog", { name: t("sectors", "pause.title", { name: SECTOR }) });
    await pausing.getByRole("textbox", { name: t("sectors", "pause.reason") }).fill(REASON);
    await pausing.getByRole("button", { name: t("sectors", "pause.submit") }).click();
    await expect(pausing).toHaveCount(0);
    await expect(toggle).not.toBeChecked();
    await expect(killSwitch.getByText(REASON)).toBeVisible();
    await expect(sectorHead.getByText(t("sectors", "state.paused"), { exact: true }).first()).toBeVisible();
    await expect(sectorHead.getByText(t("sectors", "state.running"), { exact: true })).toHaveCount(0);

    // The hub says it is held in a word on its row; the reason stays on the sector's own page, seen above.
    await page.goto(`${home}/sectors`);
    await expect(
      page
        .getByRole("list", { name: t("shell", "route.sectors") })
        .getByRole("link", { name: new RegExp(SECTOR) })
        .getByText(t("sectors", "list.paused"), { exact: true }),
    ).toBeVisible();
    await page.goto(home);
    await expect(
      page.getByRole("link", { name: t("shell", "home.sectors.pausedOne", { name: SECTOR }) }),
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

    // Resumed, the sector runs again everywhere, and the server accepts a live run again.
    await page.goto(sectorPage);
    await toggle.click();
    const resuming = page.getByRole("alertdialog", { name: t("sectors", "resume.title", { name: SECTOR }) });
    await resuming.getByRole("button", { name: t("sectors", "resume.submit") }).click();
    await expect(toggle).toBeChecked();
    await expect(sectorHead.getByText(t("sectors", "state.paused"), { exact: true })).toHaveCount(0);
    await expect(sectorHead.getByText(t("sectors", "state.running"), { exact: true }).first()).toBeVisible();

    await page.goto(home);
    await expect(
      page.getByRole("link", { name: t("shell", "home.sectors.runningOne", { name: SECTOR }) }),
    ).toBeVisible();
    await page.goto(`${home}/processes/${processId}`);
    // Wait until the sector query settles (the sector row shows the sector name instead of its id).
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
});
