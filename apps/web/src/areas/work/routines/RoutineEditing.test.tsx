import { describe, expect, test } from "bun:test";

process.env.TZ = "UTC";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../../test/app.tsx";
import { FakeSectors } from "../../sectors/fake-sectors.test.ts";
import { RUNNING_REFRESH_MS } from "./Routines.tsx";

const ROUTINES = "/workspace/workspace_birchwood/routines";
type App = Awaited<ReturnType<typeof renderApp>>;
const routine = (name: string) => within(screen.getByRole("region", { name }));

/** Opens a routine's own view: from the list, or back from one of its sub-views (the link back bears its name). */
async function openRoutine(app: App, name: string) {
  if (screen.queryByRole("region", { name }) === null)
    await app.user.click(await screen.findByRole("link", { name }));
  return within(await screen.findByRole("region", { name }));
}

async function openEditor(app: App, name: string) {
  const opened = await openRoutine(app, name);
  await app.user.click(opened.getByRole("button", { name: "Edit" }));
  return within(await screen.findByRole("form", { name: `Edit ${name}` }));
}
type Form = Awaited<ReturnType<typeof openEditor>>;

describe("editing a routine", () => {
  test("a saved draft leaves what runs alone; publishing makes it the next version", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = () => app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    let form = await openEditor(app, "Morning digest");
    const instruction = form.getByRole("textbox", { name: "Instruction" });
    await app.user.clear(instruction);
    await app.user.type(instruction, "Sum up the print queue and the paper left.");
    // The schedule it had stays when no new one is written.
    expect(form.getByText("Now: Every day at 09:00. Write a new schedule to replace it.")).toBeDefined();
    await app.user.click(form.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft of Morning digest saved")).toBeDefined();
    expect(digest()?.prompt).toBe("Sum up yesterday's print queue.");
    expect(digest()?.version).toBe(1);
    expect(digest()?.draft?.prompt).toBe("Sum up the print queue and the paper left.");
    expect(await routine("Morning digest").findByText("Not published yet")).toBeDefined();

    form = await openEditor(app, "Morning digest");
    expect(form.getByText(/^Editing a draft over version 1\./)).toBeDefined();
    expect((form.getByRole("textbox", { name: "Instruction" }) as HTMLTextAreaElement).value).toBe(
      "Sum up the print queue and the paper left.",
    );
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    expect(digest()?.version).toBe(2);
    expect(digest()?.prompt).toBe("Sum up the print queue and the paper left.");
    expect(digest()?.draft).toBeNull();
    expect(digest()?.triggers).toEqual([
      { kind: "schedule", rule: { freq: "daily", times: ["09:00"], timezone: "UTC" } },
    ]);
    // Each request says what the editor opened; publishing clears that draft in the same request.
    const saved = app.server.calls.find((call) => call.method === "saveRoutineDraft");
    expect([saved?.params.version, saved?.params.draftRevision]).toEqual([1, null]);
    const publish = app.server.calls.find((call) => call.method === "updateRoutine");
    expect(publish?.params.version).toBe(1);
    expect(publish?.params.draftRevision).toBeString();
    expect(app.server.calls.some((call) => call.method === "discardRoutineDraft")).toBe(false);
    await waitFor(() =>
      expect(routine("Morning digest").queryByText("Not published yet") === null).toBe(true),
    );
  });

  test("a publication made in between isn't overwritten: the editor says to open it again", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    const digest = app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined) digest.version = 2;
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(
      await form.findByText(
        "Someone published this routine while you were editing. Close and open it again.",
      ),
    ).toBeDefined();
    expect(digest?.name).toBe("Morning digest");
  });

  test("a draft saved from an editor opened before a publication is refused, not based on the newer one", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    const digest = app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined) digest.version = 2;
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(form.getByRole("button", { name: "Save draft" }));
    expect(
      await form.findByText(
        "Someone published this routine while you were editing. Close and open it again.",
      ),
    ).toBeDefined();
    expect(digest?.draft).toBeNull();
  });

  test("a draft is discarded without touching what's published", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined)
      digest.draft = {
        ...digest,
        prompt: "Something else.",
        updatedAt: "2026-11-14T10:00:00.000Z",
        updatedBy: "usr_ana",
        baseVersion: 1,
        revision: "rdr_1",
      };
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    await app.user.click(form.getByRole("button", { name: "Discard draft" }));
    expect(await screen.findByText("Draft of Morning digest discarded")).toBeDefined();
    expect(digest?.draft).toBeNull();
    expect(digest?.prompt).toBe("Sum up yesterday's print queue.");
    expect(digest?.version).toBe(1);
  });

  test("an event trigger carries its filter, and a second schedule or inbox isn't offered", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    await app.user.click(form.getByRole("button", { name: "Add a trigger" }));
    const rows = () => form.getAllByRole("listitem");
    const second = within(rows()[1] as HTMLElement);
    await app.user.click(second.getByRole("combobox", { name: "Runs" }));
    expect(screen.queryByRole("option", { name: "On a schedule" }) === null).toBe(true);
    await app.user.click(await screen.findByRole("option", { name: "When something happens" }));
    await app.user.click(second.getByRole("combobox", { name: "Only when done by" }));
    await app.user.click(await screen.findByRole("option", { name: "Jonas Lind" }));
    await app.user.type(second.getByRole("textbox", { name: "Only with one of the labels" }), "bug, urgent");
    await app.user.type(
      second.getByRole("textbox", { name: "Only when the title or text matches" }),
      "paper",
    );
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect((sent?.params.triggers as unknown[] | undefined)?.[1]).toEqual({
      kind: "event",
      event: "issue.created",
      filter: { authors: ["person:usr_jonas"], labels: ["bug", "urgent"], match: "paper" },
    });
    // Two triggers don't fit the sentence under the name: each is a row of its own, the filter beside it.
    const schedule = within(
      await routine("Morning digest").findByRole("group", { name: "Schedule and trigger" }),
    );
    expect(await schedule.findByText("When an issue is opened")).toBeDefined();
    expect(schedule.getByText("Every day at 09:00")).toBeDefined();
    expect(schedule.getByText("Jonas Lind · bug · urgent · /paper/")).toBeDefined();
    expect(routine("Morning digest").getByText("In a direct conversation with the agent.")).toBeDefined();
  });

  test("an edit keeps what the form doesn't change: several authors, a debate target", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    const event = {
      kind: "event" as const,
      event: "issue.created",
      filter: { authors: ["person:usr_jonas", "person:usr_iris"] },
    };
    const target = { kind: "debate" as const, agentIds: ["agt_scout", "agt_tally"], roundLimit: 3 };
    if (digest !== undefined) {
      digest.triggers = [event];
      digest.trigger = event;
      digest.target = target;
    }
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    expect(form.getAllByText("Jonas Lind, Íris Valença").length).toBeGreaterThan(0);
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest! published as version 2")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect(sent?.params.triggers).toEqual([event]);
    expect(sent?.params.target).toEqual(target);
  });

  test("a debate target stays the one the editor opened after the list reads a new one", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    const target = { kind: "debate" as const, agentIds: ["agt_scout", "agt_tally"], roundLimit: 3 };
    if (digest !== undefined) digest.target = target;
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    if (digest !== undefined) digest.target = { kind: "file" };
    await act(() => app.runtime.queryClient.invalidateQueries());
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "listRoutines").length).toBeGreaterThan(1),
    );
    await app.user.click(form.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft of Morning digest saved")).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "saveRoutineDraft")?.params.target).toEqual(
      target,
    );
  });

  test("a version published while the editor is open isn't overwritten after the list reads it", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    const digest = app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined) digest.version = 2;
    await act(() => app.runtime.queryClient.invalidateQueries());
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "listRoutines").length).toBeGreaterThan(1),
    );
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(
      await form.findByText(
        "Someone published this routine while you were editing. Close and open it again.",
      ),
    ).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "updateRoutine")?.params.version).toBe(1);
  });

  test("up to 8 triggers, and the last one can't be removed", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    expect(form.queryByRole("button", { name: "Remove this trigger" }) === null).toBe(true);
    for (let added = 1; added < 8; added++) {
      await app.user.click(form.getByRole("button", { name: "Add a trigger" }));
    }
    expect(form.getAllByRole("combobox", { name: "Runs" }).length).toBe(8);
    expect(form.queryByRole("button", { name: "Add a trigger" }) === null).toBe(true);
  });

  test("a routine that writes a document can't ask before it writes", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    await app.user.click(form.getByText("Limits"));
    const review = form.getByRole("checkbox", { name: "Ask me before it writes anything" });
    expect(review.hasAttribute("disabled")).toBe(false);
    await app.user.click(form.getByRole("combobox", { name: "Where it answers" }));
    await app.user.click(await screen.findByRole("option", { name: "As a document in Files" }));
    expect(review.hasAttribute("disabled")).toBe(true);
    expect(
      form.getByText("A routine that writes a document or opens a debate can't ask first."),
    ).toBeDefined();
  });

  test("a member who only reads a routine has no way to edit or test it", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_iris" });
    const watcher = await openRoutine(app, "Invoice watcher");
    expect(watcher.queryByRole("button", { name: "Edit" }) === null).toBe(true);
    expect(watcher.queryByRole("button", { name: "Test" }) === null).toBe(true);
  });
});

describe("testing, replaying and restoring", () => {
  test("a test shows what it would do and leaves the routine as it was", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = app.server.work.routines.find((each) => each.id === "rtn_digest");
    const lastRun = digest?.lastRun;
    await app.user.click((await openRoutine(app, "Morning digest")).getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Test" }));
    const form = within(await screen.findByRole("form", { name: "Test Morning digest" }));
    // Without a draft there's only what's published to test.
    expect(form.queryByRole("radiogroup") === null).toBe(true);
    await app.user.type(
      form.getByRole("textbox", { name: "An example of what the trigger would bring" }),
      "Paper: 2",
    );
    const start = form.getByRole("button", { name: "Start the test" });
    fireEvent.click(start);
    fireEvent.click(start);
    expect(await screen.findByText("Test of Morning digest started")).toBeDefined();
    // Back on the routine, the test is its newest run: it opens on what it would do.
    const runs = within(await routine("Morning digest").findByRole("list", { name: "Recent runs" }));
    await app.user.click(runs.getAllByRole("link")[0] as HTMLElement);
    expect(within(await screen.findByRole("group", { name: "Run" })).getByText("Test")).toBeDefined();
    const would = within(screen.getByRole("list", { name: "Would do" }));
    expect(would.getAllByText("would go ahead").length).toBeGreaterThan(0);
    const sent = app.server.calls.filter((call) => call.method === "testRoutine");
    expect(new Set(sent.map((call) => call.params.key)).size).toBe(1);
    expect(sent[0]?.params.sample).toBe("Paper: 2");
    expect(app.server.work.runs.filter((run) => run.trigger === "test").length).toBe(1);
    expect(digest?.version).toBe(1);
    expect(digest?.lastRun).toEqual(lastRun ?? null);
  });

  test("with a draft, the test picks the draft or what's published", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined)
      digest.draft = {
        ...digest,
        updatedAt: "2026-11-14T10:00:00.000Z",
        updatedBy: "usr_ana",
        baseVersion: 1,
        revision: "rdr_1",
      };
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    await app.user.click((await openRoutine(app, "Morning digest")).getByRole("button", { name: "More" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Test" }));
    const form = within(await screen.findByRole("form", { name: "Test Morning digest" }));
    await app.user.click(form.getByRole("radio", { name: "The published version" }));
    await app.user.click(form.getByRole("button", { name: "Start the test" }));
    await screen.findByText("Test of Morning digest started");
    expect(app.server.calls.find((call) => call.method === "testRoutine")?.params.draft).toBe(false);
  });

  test("a real run is replayed; a test run isn't offered for replay", async () => {
    const server = newServer();
    server.work.runs.unshift({
      ...(server.work.runs[0] as (typeof server.work.runs)[number]),
      id: "rrun_test",
      trigger: "test",
      wouldDo: [],
    });
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const digest = await openRoutine(app, "Morning digest");
    const runs = within(await digest.findByRole("list", { name: "Recent runs" }));
    // The newest is the test run: nothing to replay.
    await app.user.click(runs.getAllByRole("link")[0] as HTMLElement);
    await screen.findByRole("group", { name: "Run" });
    expect(screen.queryByRole("button", { name: "Replay" }) === null).toBe(true);
    await app.user.click(screen.getByRole("link", { name: "Morning digest" }));
    const real = within(await routine("Morning digest").findByRole("list", { name: "Recent runs" }));
    await app.user.click(real.getAllByRole("link")[1] as HTMLElement);
    await app.user.click(await screen.findByRole("button", { name: "Replay" }));
    expect(await screen.findByText("Replay of Morning digest started")).toBeDefined();
    const replayed = app.server.work.runs.find((run) => run.trigger === "replay");
    expect(replayed?.replayOf).toBe("rrun_1");
  });

  test("an older version is restored as a new one, after confirming", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await openEditor(app, "Morning digest");
    const instruction = form.getByRole("textbox", { name: "Instruction" });
    await app.user.clear(instruction);
    await app.user.type(instruction, "Changed.");
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    await screen.findByText("Morning digest published as version 2");
    await app.user.click((await openRoutine(app, "Morning digest")).getByRole("link", { name: /^Versions/ }));
    const versions = within(await screen.findByRole("list", { name: "Versions" }));
    expect(versions.getByText("Running now")).toBeDefined();
    expect(versions.queryByRole("button", { name: "Restore version 2" }) === null).toBe(true);
    await app.user.click(versions.getByRole("button", { name: "Restore version 1" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Restore version 1?" }));
    await app.user.click(confirm.getByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByText("Morning digest restored as version 3")).toBeDefined();
    const digest = app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    expect([digest?.version, digest?.prompt]).toEqual([3, "Sum up yesterday's print queue."]);
    expect(await versions.findByText(/Restored from version 1$/)).toBeDefined();
  });

  test("the run history reads again while a run is going, until it ends", async () => {
    const server = newServer();
    const first = server.work.runs[0] as (typeof server.work.runs)[number];
    first.status = "running";
    first.finishedAt = null;
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const digest = await openRoutine(app, "Morning digest");
    const runs = within(await digest.findByRole("list", { name: "Recent runs" }));
    expect(runs.getByText("Running")).toBeDefined();
    const reads = () => app.server.calls.filter((call) => call.method === "listRoutineRuns").length;
    const before = reads();
    first.status = "ok";
    first.finishedAt = "2026-11-14T09:01:00.000Z";
    await waitFor(() => expect(runs.getByText("Done")).toBeDefined(), { timeout: RUNNING_REFRESH_MS * 2 });
    const settled = reads();
    expect(settled).toBeGreaterThan(before);
    // Once it ended, the history stops reading on its own.
    await new Promise((done) => setTimeout(done, RUNNING_REFRESH_MS + 500));
    expect(reads()).toBe(settled);
  }, 20_000);

  test("a name-only edit sends each event filter field back exactly as it was saved", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    const trigger = {
      kind: "event" as const,
      event: "issue.created",
      filter: { labels: ["purchases, urgent"], match: " paper " },
    };
    if (digest !== undefined) digest.triggers = [trigger];
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(form.getByRole("button", { name: "Save draft" }));
    await waitFor(() =>
      expect(app.server.calls.some((call) => call.method === "saveRoutineDraft")).toBe(true),
    );
    const saved = app.server.calls.find((call) => call.method === "saveRoutineDraft");
    expect(saved?.params.triggers).toEqual([trigger]);
  });

  /** Ana's draft renamed version 1; someone else then published up to `latest`, each with a new instruction. */
  const overtakenDraft = (latest: number) => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    const first = server.work.versions.find((each) => each.routineId === "rtn_digest");
    if (digest !== undefined && first?.content) {
      digest.draft = {
        ...digest,
        name: "My name",
        updatedAt: "2026-11-14T10:00:00.000Z",
        updatedBy: "usr_ana",
        baseVersion: 1,
        revision: "rdr_1",
      };
      for (let n = 2; n <= latest; n++)
        server.work.versions.push({
          ...first,
          n,
          content: { ...first.content, prompt: `Someone else's v${n}.` },
        });
      digest.version = latest;
      digest.prompt = `Someone else's v${latest}.`;
    }
    return { server, digest };
  };

  /** Types an instruction the draft's base didn't have, keeps the draft and publishes over `latest`. */
  const keepAndPublish = async (app: Awaited<ReturnType<typeof renderApp>>, form: Form, latest: number) => {
    expect(form.queryByText(/Both changed/) === null).toBe(true);
    // The draft only renamed it; the instruction typed now would replace the newest version's.
    const instruction = form.getByRole("textbox", { name: "Instruction" });
    await app.user.clear(instruction);
    await app.user.type(instruction, "My draft.");
    expect(await form.findByText(/Both changed Instruction: keeping applies the draft's\.$/)).toBeDefined();
    expect((form.getByRole("button", { name: "Publish" }) as HTMLButtonElement).disabled).toBe(true);
    await app.user.click(form.getByRole("button", { name: "Keep my draft" }));
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(`My name published as version ${latest + 1}`)).toBeDefined();
  };

  test("an overtaken draft is kept only once its base is read, naming what the open form would replace", async () => {
    const { server, digest } = overtakenDraft(2);
    const held = server.hold("getRoutineVersion");
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    expect(form.getByText(/^Version 2 was published after this draft/)).toBeDefined();
    const keep = () => form.getByRole("button", { name: "Keep my draft" }) as HTMLButtonElement;
    expect(keep().disabled).toBe(true);
    held.release();
    await waitFor(() => expect(keep().disabled).toBe(false));
    await keepAndPublish(app, form, 2);
    expect([digest?.prompt, digest?.draft]).toEqual(["My draft.", null]);
  });

  test("a draft whose base is older than the newest 100 versions still names the conflict", async () => {
    const { server, digest } = overtakenDraft(101);
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    expect(form.getByText(/^Version 101 was published after this draft/)).toBeDefined();
    await waitFor(() =>
      expect((form.getByRole("button", { name: "Keep my draft" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await keepAndPublish(app, form, 101);
    const sent = app.server.calls.find((call) => call.method === "updateRoutine");
    expect([sent?.params.version, digest?.prompt, digest?.draft]).toEqual([101, "My draft.", null]);
  });

  test("a restore goes over the version its confirmation opened on", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const digest = app.server.work.routines.find((routine) => routine.id === "rtn_digest");
    const form = await openEditor(app, "Morning digest");
    await app.user.type(form.getByRole("textbox", { name: "Name" }), "!");
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    await screen.findByText("Morning digest! published as version 2");
    await app.user.click(
      (await openRoutine(app, "Morning digest!")).getByRole("link", { name: /^Versions/ }),
    );
    const versions = within(await screen.findByRole("list", { name: "Versions" }));
    await app.user.click(versions.getByRole("button", { name: "Restore version 1" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Restore version 1?" }));
    // Someone publishes version 3 while the confirmation is open, and the list reads it.
    if (digest !== undefined) digest.version = 3;
    await act(() => app.runtime.queryClient.invalidateQueries());
    await app.user.click(confirm.getByRole("button", { name: "Restore version 1" }));
    await waitFor(() =>
      expect(app.server.calls.some((call) => call.method === "restoreRoutineVersion")).toBe(true),
    );
    const sent = app.server.calls.find((call) => call.method === "restoreRoutineVersion");
    expect([Number(sent?.params.version), digest?.version]).toEqual([2, 3]);
  });
});

describe("who a routine answers through, and the sectors at its debate", () => {
  async function newRoutine(app: App, name: string) {
    await app.user.click(await screen.findByRole("button", { name: "New routine" }));
    const form = within(await screen.findByRole("form", { name: "New routine" }));
    await app.user.type(form.getByRole("textbox", { name: "Name" }), name);
    await app.user.type(form.getByRole("textbox", { name: "Instruction" }), "Weigh the paper supplier.");
    await app.user.type(form.getByRole("textbox", { name: "Schedule" }), "every day at 9am");
    expect(await form.findByText(/^Every day at 09:00\. Next run /)).toBeDefined();
    return form;
  }

  test("a new routine picks no agent: it answers through the Principal Agent", async () => {
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana" });
    const form = await newRoutine(app, "Paper check");
    expect(form.queryByRole("combobox", { name: "Agent" }) === null).toBe(true);
    await app.user.click(form.getByRole("button", { name: "Create routine" }));
    expect(await screen.findByText("Paper check created")).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "createRoutine")?.params.agentId).toBeNull();
    // The server gives it the workspace's Principal Agent.
    expect(app.server.work.routines.find((routine) => routine.name === "Paper check")?.agentId).toBe(
      "agt_scout",
    );
  });

  test("a debate routine seats the person's own sectors, with no agent picked", async () => {
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_iris", server });
    const form = await newRoutine(app, "Supplier debate");
    await chooseOption(
      app,
      form.getByRole("combobox", { name: "Where it answers" }),
      "As a debate between sectors",
    );
    // Íris leads Print: the other sectors aren't hers to seat.
    await app.user.click(await form.findByRole("checkbox", { name: "Print" }));
    expect(form.queryByRole("checkbox", { name: "Shipping" }) === null).toBe(true);
    await chooseOption(app, form.getByRole("combobox", { name: "Rounds of challenge" }), "2");
    await app.user.click(form.getByRole("button", { name: "Create routine" }));
    expect(await screen.findByText("Supplier debate created")).toBeDefined();
    const sent = app.server.calls.find((call) => call.method === "createRoutine");
    expect(sent?.params.agentId).toBeNull();
    expect(sent?.params.target).toEqual({
      kind: "debate",
      agentIds: [],
      sectorIds: ["sec_print"],
      roundLimit: 2,
    });
    expect(sent?.params.policy).toMatchObject({ review: false });
  });

  test("a debate with no sector picked holds the routine back", async () => {
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await newRoutine(app, "Empty debate");
    await chooseOption(
      app,
      form.getByRole("combobox", { name: "Where it answers" }),
      "As a debate between sectors",
    );
    await form.findByRole("checkbox", { name: "Print" });
    expect(form.getByRole("button", { name: "Create routine" }).hasAttribute("disabled")).toBe(true);
  });

  test("an older routine keeps the agent it was made with, and offers no other", async () => {
    const server = newServer();
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    if (digest !== undefined) digest.agentId = "agt_tally";
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    expect(form.queryByRole("combobox", { name: "Agent" }) === null).toBe(true);
    expect(form.queryByText(/Tally/) === null).toBe(true);
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "updateRoutine")?.params.agentId).toBe(
      "agt_tally",
    );
  });

  test("a sector debate routine opens on its sectors and rounds", async () => {
    const server = newServer();
    new FakeSectors(server);
    const digest = server.work.routines.find((routine) => routine.id === "rtn_digest");
    const target = { kind: "debate" as const, agentIds: [], sectorIds: ["sec_print"], roundLimit: 3 };
    if (digest !== undefined) digest.target = target;
    const app = await renderApp({ path: ROUTINES, signedInAs: "usr_ana", server });
    const form = await openEditor(app, "Morning digest");
    const print = await form.findByRole("checkbox", { name: "Print" });
    expect(print.getAttribute("aria-checked")).toBe("true");
    await app.user.click(form.getByRole("checkbox", { name: "Shipping" }));
    await app.user.click(form.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText("Morning digest published as version 2")).toBeDefined();
    expect(app.server.calls.find((call) => call.method === "updateRoutine")?.params.target).toEqual({
      ...target,
      sectorIds: ["sec_print", "sec_shipping"],
    });
  });
});
