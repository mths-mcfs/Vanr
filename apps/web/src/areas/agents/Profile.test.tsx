import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import type { Agent, AgentAppearance } from "@vanr/contract";
import { type App, chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const SERVER_AGENTS = join(import.meta.dirname, "../../../../server/src/agents.ts");
const BASE = "/workspace/workspace_birchwood/agents";
const path = (agentId: string, tab?: string) => `${BASE}/${agentId}${tab === undefined ? "" : `?tab=${tab}`}`;
const agentIn = (app: App, id: string) => {
  const found = app.server.agents.find((agent) => agent.id === id);
  if (found === undefined) throw new Error(`no agent ${id}`);
  return found;
};

describe("an agent's profile", () => {
  test("who it is, what answers for it, and a way to talk to it", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    const cover = screen.getByRole("heading", { level: 1 }).parentElement?.textContent ?? "";
    expect(cover).toContain("@scout");
    expect(cover).toContain("Assistant");
    // Scout has a run going in the seed.
    expect(cover).toContain("At work");
    await waitFor(() => expect(screen.getByText("Model · Claude Haiku 5.5")).toBeDefined());
    expect(document.title).toBe("Scout | Birchwood Labs | Vanr");
    // Scout is the Principal Agent: its direct message is its own place.
    await app.user.click(screen.getByRole("button", { name: "Message Scout" }));
    await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/agent"));
  });

  test("the header says it is at work, not that a run is going: the run may wait on a person", async () => {
    const server = newServer();
    for (const run of server.runs) run.status = "paused_for_approval";
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    const name = await screen.findByRole("heading", { level: 1, name: "Scout" });
    const cover = name.parentElement;
    expect(cover?.textContent).toContain("At work");
    expect(cover?.querySelectorAll('[data-status="running"]').length).toBe(0);
  });

  test("the overview: what it did lately, and no channel modes to set", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana" });
    const lately = await screen.findByRole("list", { name: "Lately" });
    expect(lately.textContent).toContain("Summarized the print queue");
    expect(screen.queryByRole("combobox") === null).toBe(true);
    expect(screen.queryByRole("checkbox") === null).toBe(true);
  });

  test("its owner learns only that someone's private draft is being written, and can stop it", async () => {
    const server = newServer();
    server.agentWork.privateDrafts.set("agt_scout", 1);
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana", server });
    const note = await screen.findByText(/A private draft is being written for someone/);
    await app.user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByText(/A private draft is being written/) === null).toBe(true));
    expect(note.textContent).not.toContain("run_");
    expect(app.server.calls.some((call) => call.method === "stopPrivateDrafts")).toBe(true);
  });

  test("a member who may not stop the agent's runs is told nothing about private drafts", async () => {
    const server = newServer();
    server.agentWork.privateDrafts.set("agt_scout", 1);
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    await screen.findByRole("list", { name: "Lately" });
    expect(screen.queryByText(/private draft/i) === null).toBe(true);
  });

  test("the month's spend shows only to whoever may view usage", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: "Lately" });
    expect(screen.queryByRole("heading", { name: "This month" }) === null).toBe(true);
    expect(screen.queryByText("Spent") === null).toBe(true);
  });

  test("an admin sees the month's runs, spend, any active agent cap, and the link to sectors", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_jonas" });
    expect(await screen.findByRole("heading", { name: "This month" })).toBeDefined();
    expect(screen.getByText("Spent")).toBeDefined();
    expect(screen.getByText("Budget")).toBeDefined();
    const month = screen.getByRole("region", { name: "This month" });
    expect(within(month).getByText(/Operational budgets live in Sectors/)).toBeDefined();
    expect(within(month).getByRole("link", { name: "Open sectors" }).getAttribute("href")).toBe(
      "/workspace/workspace_birchwood/sectors",
    );
  });

  test("the tabs live in the address", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await app.user.click(await screen.findByRole("tab", { name: "Activity" }));
    expect(app.address()).toBe(path("agt_scout", "activity"));
    expect(await screen.findByRole("list", { name: "Activity" })).toBeDefined();
  });

  test("an agent that does not exist is not asked for again", async () => {
    const server = newServer();
    server.force(
      "getAgent",
      { kind: "error", status: 404, code: "not_found", message: "Agent not found" },
      5,
    );
    await renderApp({ path: path("agt_nobody"), signedInAs: "usr_iris", server });
    expect((await screen.findByRole("alert")).textContent).toContain("The agent could not be loaded");
    expect(server.calls.filter((call) => call.method === "getAgent")).toHaveLength(1);
  });

  test("whether a person may talk to the agent follows its audience, for that person", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.audience = { mode: "owner", userIds: [] };
    await renderApp({ path: path("agt_tally"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    expect(screen.queryByRole("button", { name: "Message Tally" }) === null).toBe(true);
  });

  test("the agent's owner may talk to it when its audience is only the owner", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.audience = { mode: "owner", userIds: [] };
    await renderApp({ path: path("agt_tally"), signedInAs: "usr_jonas", server });
    expect(await screen.findByRole("button", { name: "Message Tally" })).toBeDefined();
  });

  test("an archived agent says so and offers no conversation", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana", server });
    expect(await screen.findByText(/This agent is archived/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Message Scout" }) === null).toBe(true);
  });
});

describe("the instructions and their history", () => {
  test("an admin saves a new text with a reason, compares and goes back to an old version", async () => {
    const app = await renderApp({ path: path("agt_scout", "instructions"), signedInAs: "usr_jonas" });
    const editor = await screen.findByRole("textbox", { name: "Instructions" });
    await app.user.type(editor, "Be brief.");
    await app.user.type(screen.getByLabelText("Why this change (optional)"), "Shorter answers");
    await app.user.click(screen.getByRole("button", { name: "Save instructions" }));
    expect(await screen.findByText("Instructions saved")).toBeDefined();
    expect(agentIn(app, "agt_scout").instructions).toBe("Be brief.");

    const history = await screen.findByRole("list", { name: "History" });
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(2));
    const [latest] = within(history).getAllByRole("listitem");
    expect(latest?.textContent).toContain("Version 2");
    expect(latest?.textContent).toContain("Edited");
    expect(latest?.textContent).toContain("Jonas Lind");
    expect(latest?.textContent).toContain("Current");
    expect(latest?.textContent).toContain("Shorter answers");

    await app.user.click(within(history).getByRole("button", { name: "Compare with the one before" }));
    const diff = screen.getByRole("region", { name: "Changes" });
    expect(diff.textContent).toContain("+1 / −0 lines");
    expect(diff.textContent).toContain("+ Be brief.");

    await app.user.click(within(history).getByRole("button", { name: "Go back to this version" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Go back to version 1?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Go back to this version" }));
    expect(await screen.findByText("Version 1 is the current text again")).toBeDefined();
    expect(agentIn(app, "agt_scout").instructions).toBe("");
    await waitFor(() =>
      expect(within(screen.getByRole("list", { name: "History" })).getAllByRole("listitem")).toHaveLength(3),
    );
  });

  test("the saved toast survives the editor starting over before the history comes back (R1)", async () => {
    const app = await renderApp({ path: path("agt_scout", "instructions"), signedInAs: "usr_jonas" });
    await screen.findByRole("list", { name: "History" });
    const history = app.server.hold("listAgentInstructionVersions");
    await app.user.type(screen.getByRole("textbox", { name: "Instructions" }), "Be brief.");
    await app.user.click(screen.getByRole("button", { name: "Save instructions" }));
    // The agent comes back with the new text first: the editor starts over while the history still loads.
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    history.release();
    expect(await screen.findByText("Instructions saved")).toBeDefined();
  });

  test("a member reads the instructions and their history, and changes nothing", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.instructions = "Keep the queue moving.";
    await renderApp({ path: path("agt_scout", "instructions"), signedInAs: "usr_iris", server });
    const editor = (await screen.findByRole("textbox", { name: "Instructions" })) as HTMLTextAreaElement;
    expect(editor.readOnly).toBe(true);
    expect(screen.getByText("Only admins change the instructions.")).toBeDefined();
    await screen.findByRole("list", { name: "History" });
    expect(screen.queryByRole("button", { name: "Go back to this version" }) === null).toBe(true);
  });

  test("a history that fails to load can be tried again", async () => {
    const server = newServer();
    server.force("listAgentInstructionVersions", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: path("agt_scout", "instructions"), signedInAs: "usr_iris", server });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The history could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "History" })).toBeDefined();
  });
});

describe("the model", () => {
  test("an admin changes the model, and the pick stays on the model harness: no runner's plan to choose", async () => {
    const app = await renderApp({ path: path("agt_scout", "model"), signedInAs: "usr_jonas" });
    await chooseOption(app, await screen.findByRole("combobox", { name: "Model" }), "Claude Opus 5.5");
    expect(await screen.findByText("Model saved")).toBeDefined();
    expect(agentIn(app, "agt_scout").model).toBe("claude-opus-5-5");
    const sent = app.server.calls.filter((call) => call.method === "setAgentRuntime").at(-1)?.params ?? {};
    expect(sent.harness).toBe("model");
    expect(screen.queryByRole("radio") === null).toBe(true);
    expect(screen.queryByText(/Claude Code|Codex/) === null).toBe(true);
  });

  test("an older agent on a runner's harness picks even its saved model to come back to the model harness (R3)", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) {
      tally.model = "claude-opus-5-5";
      tally.harness = { ...tally.harness, kind: "claude_code", modelLabel: "Opus" };
    }
    const app = await renderApp({ path: path("agt_tally", "model"), signedInAs: "usr_jonas", server });
    const model = await screen.findByRole("combobox", { name: "Model" });
    // The runner's "Opus" is not one of the key's models: nothing shows as picked.
    expect(model.textContent).toBe("Pick a model");
    expect(screen.getByText(/It answers through Claude Code on a runner/)).toBeDefined();
    await app.user.click(model);
    const options = await screen.findAllByRole("option");
    expect(options.map((each) => each.textContent)).not.toContain("Opus");
    await app.user.click(options.find((each) => each.textContent === "Claude Opus 5.5") as HTMLElement);
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "setAgentRuntime").at(-1)?.params).toMatchObject({
        harness: "model",
        model: "claude-opus-5-5",
      }),
    );
  });

  test("a member sees the model locked", async () => {
    await renderApp({ path: path("agt_scout", "model"), signedInAs: "usr_iris" });
    expect(await screen.findByText("Only admins change the model.")).toBeDefined();
    const model = screen.getByRole("combobox", { name: "Model" });
    expect(model.hasAttribute("disabled") || model.getAttribute("data-disabled") !== null).toBe(true);
  });

  test("only the models its key runs are offered, none without a key, and the saved one keeps its name", async () => {
    const server = newServer();
    for (const agent of server.agents) {
      agent.model = "gpt-6.2-sol";
      agent.harness = { ...agent.harness, model: "gpt-6.2-sol", modelLabel: "GPT-6.2 Sol" };
    }
    const offered = async (name = "GPT-6.2 Sol") => {
      const app = await renderApp({ path: path("agt_scout", "model"), signedInAs: "usr_jonas", server });
      const model = await screen.findByRole("combobox", { name: "Model" });
      expect(model.textContent).toBe(name);
      await app.user.click(model);
      const options = await screen.findAllByRole("option");
      const found = options.map((each) => [each.textContent, each.getAttribute("aria-disabled") === "true"]);
      cleanup();
      return found;
    };
    expect(await offered()).toEqual([["GPT-6.2 Sol", false]]);
    server.agentWork.withoutKey.add("agt_scout");
    expect(await offered()).toEqual([["GPT-6.2 Sol", true]]);
    // Out of the catalog: its id is the only name there is.
    for (const agent of server.agents) agent.harness = { ...agent.harness, modelLabel: null };
    expect(await offered("gpt-6.2-sol")).toEqual([["gpt-6.2-sol", true]]);
  });

  test("a member reads the model's name on the cover, though their own list leaves its provider out", async () => {
    const server = newServer();
    for (const agent of server.agents)
      agent.harness = { ...agent.harness, model: "gemini-4-neon", modelLabel: "Gemini 4 Neon" };
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    expect(await screen.findByText("Model · Gemini 4 Neon")).toBeDefined();
    expect(app.server.calls.some((call) => call.method === "listModels")).toBe(false);
  });

  // The saved columns go through the server's own serializer, so the cover is checked against what it really sends.
  test.each([
    ["claude_code", null, "Claude Code"],
    ["claude_code", "opus", "Claude Code · Opus"],
    ["model", null, "Model · GPT-6.2 Sol"],
    ["model", "opus", "Model · GPT-6.2 Sol"],
  ] as const)("on %s with %p saved for the runner, a member's cover reads %s", async (kind, saved, cover) => {
    const { toAgent }: { toAgent: (row: object, viewerId: string, ...flags: boolean[]) => Agent } =
      await import(SERVER_AGENTS);
    const server = newServer();
    for (const agent of server.agents) {
      const row = { ...agent, model: "gpt-6.2-sol", harnessKind: kind, harnessModel: saved };
      const dates = { createdAt: new Date(agent.createdAt), archivedAt: null };
      const { model, harness } = toAgent({ ...row, ...dates, environmentId: null }, "usr_iris", false, false);
      Object.assign(agent, { model, harness });
    }
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    const name = await screen.findByRole("heading", { level: 1, name: "Scout" });
    const label = within(name.parentElement as HTMLElement).getByText(/^(Model|Claude Code)/);
    expect(label.textContent).toBe(cover);
  });
});

describe("the agent's skills", () => {
  test("whoever edits the agent turns a skill on", async () => {
    const app = await renderApp({ path: path("agt_scout", "skills"), signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: "Skills" });
    await app.user.click(within(list).getByRole("switch", { name: /Release notes/ }));
    expect(await screen.findByText("Release notes is on for this agent")).toBeDefined();
    expect(app.server.agentWork.extra(agentIn(app, "agt_scout")).skills.get("skl_release")).toBe(true);
  });

  test("a member sees which are on without the switches", async () => {
    await renderApp({ path: path("agt_scout", "skills"), signedInAs: "usr_iris" });
    const list = await screen.findByRole("list", { name: "Skills" });
    expect(
      within(list)
        .getByRole("switch", { name: /Release notes/ })
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  test("no skills in the workspace: where to make one", async () => {
    const server = newServer();
    server.agentWork.skills = [];
    await renderApp({ path: path("agt_scout", "skills"), signedInAs: "usr_ana", server });
    expect(await screen.findByText("The workspace has no skills yet")).toBeDefined();
    expect(screen.getByRole("link", { name: "Open the skills catalog" })).toBeDefined();
  });
});

describe("activity and saving a run as a skill", () => {
  test("an admin drafts a skill from a finished run, saves it and turns it on here", async () => {
    const app = await renderApp({ path: path("agt_scout", "activity"), signedInAs: "usr_jonas" });
    const runs = await screen.findByRole("list", { name: "Activity" });
    const [done, failed] = within(runs).getAllByRole("listitem");
    expect(done?.textContent).toContain("Done");
    expect(failed?.textContent).toContain("Failed");
    expect(within(failed as HTMLElement).queryByRole("button", { name: "Save as a skill" }) === null).toBe(
      true,
    );

    await app.user.click(within(done as HTMLElement).getByRole("button", { name: "Save as a skill" }));
    const dialog = await screen.findByRole("dialog", { name: "Save this run as a skill" });
    expect(await within(dialog).findByText("The test model wrote this draft, not a real one.")).toBeDefined();
    expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Summarized the print queue",
    );
    await app.user.click(within(dialog).getByRole("button", { name: "Save the skill" }));
    expect(await screen.findByText("Summarized the print queue was added to the skills")).toBeDefined();
    const saved = app.server.agentWork.skills.find((skill) => skill.name === "Summarized the print queue");
    expect(saved?.sourceRunId).toBe("run_scout_1");

    await app.user.click(within(dialog).getByRole("button", { name: "Turn it on for Scout" }));
    await waitFor(() =>
      expect(app.server.agentWork.extra(agentIn(app, "agt_scout")).skills.get(saved?.id ?? "")).toBe(true),
    );
  });

  test("a run from a private place asks before the whole workspace may read it", async () => {
    const server = newServer();
    server.agentWork.privateRuns.add("run_scout_1");
    const app = await renderApp({ path: path("agt_scout", "activity"), signedInAs: "usr_jonas", server });
    const runs = await screen.findByRole("list", { name: "Activity" });
    await app.user.click(within(runs).getAllByRole("button", { name: "Save as a skill" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Save this run as a skill" });
    await within(dialog).findByText(/private channel or a direct message/);
    const save = within(dialog).getByRole("button", { name: "Save the skill" });
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.click(within(dialog).getByRole("checkbox", { name: /All workspace members may read/ }));
    expect(save.hasAttribute("disabled")).toBe(false);
  });

  test("an archived agent's run still becomes a skill, but the skill is not turned on for it", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    const app = await renderApp({ path: path("agt_scout", "activity"), signedInAs: "usr_jonas", server });
    const runs = await screen.findByRole("list", { name: "Activity" });
    await app.user.click(within(runs).getAllByRole("button", { name: "Save as a skill" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Save this run as a skill" });
    await within(dialog).findByLabelText("Name");
    await app.user.click(within(dialog).getByRole("button", { name: "Save the skill" }));
    expect(await screen.findByText("Summarized the print queue was added to the skills")).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Turn it on for Scout" }) === null).toBe(true);
    expect(
      within(dialog).getByText("Scout is archived, so the skill was not turned on for it."),
    ).toBeDefined();
  });

  test("a member sees the runs without the button", async () => {
    await renderApp({ path: path("agt_scout", "activity"), signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: "Activity" });
    expect(screen.queryByRole("button", { name: "Save as a skill" }) === null).toBe(true);
  });

  test("no runs yet: where they come from", async () => {
    await renderApp({ path: path("agt_tally", "activity"), signedInAs: "usr_iris" });
    expect(await screen.findByText("No runs yet")).toBeDefined();
  });
});

describe("the agent's settings", () => {
  test("its owner without the admin role changes only who may talk to it", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.ownerUserId = "usr_iris";
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_iris", server });
    expect(await screen.findByText(/As its owner you change/)).toBeDefined();
    expect((screen.getByLabelText("Name") as HTMLInputElement).readOnly).toBe(true);
    await app.user.click(screen.getByRole("radio", { name: "Only its owner" }));
    await app.user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    expect(agentIn(app, "agt_tally").audience.mode).toBe("owner");
    const sent = server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect(Object.keys(sent).sort()).toEqual(["agentId", "appearance", "audience", "workspaceId"]);
  });

  test("a new look shows in the preview and on the cover once saved, and leaves nothing unsaved", async () => {
    const server = newServer();
    // Saved before bodies existed, with its keys in the order the database gives them back.
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.appearance = { eyes: "sleepy", adornment: "leaf", color: "moss" };
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas", server });
    const part = async (name: string) => within(await screen.findByRole("group", { name }));
    const pressed = async (group: string, option: string) =>
      (await part(group)).getByRole("button", { name: option }).getAttribute("aria-pressed");
    const look = (sigil: Element | null) =>
      ["tone", "body", "eyes", "ink"].map((part) => sigil?.getAttribute(`data-${part}`));
    const preview = () => look(screen.getByRole("img", { name: "How the agent looks" }));
    const cover = () => look(document.querySelector(".agent-cover .vr-sigil"));
    const unsaved = () => screen.queryByText("Unsaved changes") !== null;

    // Each saved value shows as the option it is drawn as, and nothing is waiting to be saved.
    expect(await pressed("Tile color", "Lime")).toBe("true");
    expect(await pressed("Eyes", "Sleepy")).toBe("true");
    expect(await pressed("Body", "Cat")).toBe("true");
    expect(await pressed("Ink", "Dark")).toBe("true");
    expect(unsaved()).toBe(false);
    expect(preview()).toEqual(["lima", "cat", "sleepy", "dark"]);
    expect(cover()).toEqual(preview());

    // Picking another ink and going back leaves nothing to save.
    await app.user.click((await part("Ink")).getByRole("button", { name: "Light" }));
    expect(unsaved()).toBe(true);
    await app.user.click((await part("Ink")).getByRole("button", { name: "Dark" }));
    expect(unsaved()).toBe(false);

    await app.user.click((await part("Body")).getByRole("button", { name: "Ghost" }));
    await app.user.click((await part("Ink")).getByRole("button", { name: "Light" }));
    expect(preview()).toEqual(["lima", "ghost", "sleepy", "light"]);
    expect(cover()).toEqual(["lima", "cat", "sleepy", "dark"]);
    await app.user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    // What was not picked stays as it was saved.
    expect(agentIn(app, "agt_tally").appearance).toEqual({
      color: "moss",
      eyes: "sleepy",
      adornment: "leaf",
      body: "ghost",
      ink: "light",
    });
    await waitFor(() => expect(cover()).toEqual(preview()));
    expect(unsaved()).toBe(false);
  });

  test("Shuffle gives the agent another look, and saving it keeps the parts that are no longer drawn", async () => {
    const server = newServer();
    const earlier = { adornment: "leaf", mouth: "grin", extra: "tie" } as const;
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.appearance = { ...earlier, color: "moss", eyes: "sleepy" };
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas", server });
    const preview = await screen.findByRole("img", { name: "How the agent looks" });
    const look = () => JSON.stringify({ ...preview.dataset });
    const before = look();
    // One shuffle in a thousand lands on the look it had; a few more tries rule that out.
    for (let i = 0; i < 4 && look() === before; i++)
      await app.user.click(screen.getByRole("button", { name: "Shuffle" }));
    expect(look() === before).toBe(false);
    await app.user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    expect(agentIn(app, "agt_tally").appearance).toEqual({
      ...earlier,
      body: preview.dataset.body,
      color: preview.dataset.tone,
      eyes: preview.dataset.eyes,
      ink: preview.dataset.ink,
    } as AgentAppearance);
  });

  test("Enter in a read-only settings form sends nothing", async () => {
    const app = await renderApp({ path: path("agt_scout", "settings"), signedInAs: "usr_iris" });
    await app.user.type(await screen.findByLabelText("Name"), "{Enter}");
    expect(app.server.calls.some((call) => call.method === "updateAgent")).toBe(false);
  });

  test("an archived agent's settings send nothing, even for an admin", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    const app = await renderApp({ path: path("agt_scout", "settings"), signedInAs: "usr_jonas", server });
    await app.user.type(await screen.findByLabelText("Name"), "{Enter}");
    expect(server.calls.some((call) => call.method === "updateAgent")).toBe(false);
  });
});

describe("the Principal Agent's settings", () => {
  const SETTINGS = "/workspace/workspace_birchwood/settings/agent";

  test("an admin finds it in the workspace's settings, with its own tabs and no Environment", async () => {
    await renderApp({ path: SETTINGS, signedInAs: "usr_jonas" });
    const name = await screen.findByRole("heading", { level: 3, name: "Scout" });
    expect(name.parentElement?.textContent).toContain("Principal Agent");
    const tabs = within(screen.getByRole("tablist", { name: "Agent sections" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Overview",
      "Instructions",
      "Lab",
      "Memory",
      "Model",
      "Skills",
      "Activity",
      "Settings",
    ]);
    // Its own place is where people talk to it: no button for it here.
    expect(screen.queryByRole("button", { name: "Message Scout" }) === null).toBe(true);
  });

  test("its tabs live in the address, and one it does not have opens the overview", async () => {
    const app = await renderApp({ path: `${SETTINGS}?tab=environment`, signedInAs: "usr_jonas" });
    expect((await screen.findByRole("tab", { name: "Overview" })).getAttribute("aria-selected")).toBe("true");
    await app.user.click(screen.getByRole("tab", { name: "Activity" }));
    expect(app.address()).toBe(`${SETTINGS}?tab=activity`);
    expect(await screen.findByRole("list", { name: "Activity" })).toBeDefined();
  });

  test("the saved toast survives the form starting over before the agent list comes back (R1)", async () => {
    const app = await renderApp({ path: `${SETTINGS}?tab=settings`, signedInAs: "usr_jonas" });
    const form = await screen.findByRole("form", { name: "Settings" });
    const agents = app.server.hold("listAgents");
    await app.user.clear(within(form).getByLabelText("Name"));
    await app.user.type(within(form).getByLabelText("Name"), "Kiln Bot");
    await app.user.click(within(form).getByRole("button", { name: "Save settings" }));
    // The agent comes back renamed first: the form starts over while the list of agents still loads.
    await waitFor(() => expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("Kiln Bot"));
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    agents.release();
    expect(await screen.findByText("Settings saved")).toBeDefined();
  });

  test("its settings neither name another Principal Agent nor archive it", async () => {
    const app = await renderApp({ path: `${SETTINGS}?tab=settings`, signedInAs: "usr_jonas" });
    const form = await screen.findByRole("form", { name: "Settings" });
    await app.user.clear(within(form).getByLabelText("Name"));
    await app.user.type(within(form).getByLabelText("Name"), "Kiln Bot");
    await app.user.click(within(form).getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    expect(agentIn(app, "agt_scout").name).toBe("Kiln Bot");
    // The shell's section is named after it; inside, its settings are the form alone.
    const panel = within(screen.getByRole("tabpanel"));
    expect(panel.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual([
      "Settings",
    ]);
    expect(panel.queryByRole("button", { name: /Principal Agent|Remove the role|Archive/ }) === null).toBe(
      true,
    );
    const sent = app.server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect("isPrimary" in sent).toBe(false);
  });

  test("a workspace without one says so", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    await renderApp({ path: SETTINGS, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("This workspace has no Principal Agent yet.")).toBeDefined();
  });

  test.each(["/workspace/workspace_birchwood/agents", "/workspace/workspace_birchwood/agents/new"])(
    "the old team's address %s leads to it",
    async (from) => {
      const app = await renderApp({ path: from, signedInAs: "usr_jonas" });
      await waitFor(() => expect(app.address()).toBe(SETTINGS));
      expect(await screen.findByRole("heading", { level: 3, name: "Scout" })).toBeDefined();
    },
  );

  test.each(["/workspace/workspace_birchwood/agents", "/workspace/workspace_birchwood/agents/new"])(
    "a member who may not manage agents goes from %s to its own place instead (R2)",
    async (from) => {
      const app = await renderApp({ path: from, signedInAs: "usr_iris" });
      await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/agent"));
      expect(screen.queryByText("This section is for admins") === null).toBe(true);
    },
  );

  test("a non-admin owner of the Principal Agent cannot edit its audience, and saves appearance alone (A2)", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) {
      tally.isPrimary = true;
      tally.ownerUserId = "usr_iris";
    }
    const app = await renderApp({ path: path("agt_tally"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    await app.user.click(screen.getByRole("tab", { name: "Settings" }));
    const form = await screen.findByRole("form", { name: "Settings" });
    const radios = within(form).getAllByRole("radio");
    expect(radios.length).toBeGreaterThan(0);
    for (const radio of radios) {
      expect(radio.hasAttribute("disabled") || radio.getAttribute("aria-disabled") === "true").toBe(true);
    }
    await app.user.click(within(form).getByRole("button", { name: "Save settings" }));
    await screen.findByText("Settings saved");
    const sent = server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect(sent.appearance).toBeDefined();
    expect("audience" in sent).toBe(false);
  });
});
