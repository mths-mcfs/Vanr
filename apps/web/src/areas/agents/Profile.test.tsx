import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import type { Agent, AgentAppearance } from "@vanr/contract";
import { type App, chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const SERVER_AGENTS = join(import.meta.dirname, "../../../../server/src/agents.ts");
const BASE = "/workspace/workspace_birchwood/agents";
const path = (agentId: string, view?: string) =>
  `${BASE}/${agentId}${view === undefined ? "" : `?view=${view}`}`;
const agentIn = (app: App, id: string) => {
  const found = app.server.agents.find((agent) => agent.id === id);
  if (found === undefined) throw new Error(`no agent ${id}`);
  return found;
};

describe("the agent's place", () => {
  test("who it is, what answers for it, and rows into the rest, with no tabs", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    const name = await screen.findByRole("heading", { level: 1, name: "Scout" });
    const identity = name.closest("a");
    expect(identity?.textContent).toContain(
      "Principal agent. Talks to you, builds the sectors and dispatches the work.",
    );
    // Scout has a run going in the seed.
    expect(identity?.textContent).toContain("At work");
    expect(identity?.getAttribute("href")).toBe(path("agt_scout", "profile"));
    expect(screen.getByRole("link", { name: /^Model/ }).textContent).toContain("Claude Haiku 5.5");
    expect(screen.getByRole("link", { name: /^Instructions/ }).getAttribute("href")).toBe(
      path("agt_scout", "instructions"),
    );
    for (const row of ["Memory", "Activity", "Browser", "Where the work runs"])
      expect(screen.getByRole("link", { name: new RegExp(`^${row}`) })).toBeDefined();
    // The place has no tab strip of its own: the long parts are rows.
    expect(screen.queryByRole("tab", { name: /Activity|Overview/ }) === null).toBe(true);
    expect(document.title).toBe("Scout | Birchwood Labs | Vanr");
  });

  test("the face says it is at work, not that a run is going: the run may wait on a person", async () => {
    const server = newServer();
    for (const run of server.runs) run.status = "paused_for_approval";
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    const name = await screen.findByRole("heading", { level: 1, name: "Scout" });
    expect(name.closest("a")?.textContent).toContain("At work");
    expect(document.querySelectorAll('[data-status="running"]').length).toBe(0);
  });

  test("the place has no channel modes to set", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Scout" });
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
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    expect(screen.queryByText(/private draft/i) === null).toBe(true);
  });

  test("the month's budget shows only to whoever may view usage", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    expect(screen.queryByRole("meter") === null).toBe(true);
    expect(screen.queryByText(/budget/) === null).toBe(true);
  });

  test("an admin sees the month's spend against the budget, and the budget leads to the sectors", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_jonas" });
    const meter = await screen.findByRole("meter", { name: /budget$/ });
    expect(meter.getAttribute("aria-valuetext")).toBe("$5 of $50");
    const row = meter.closest("a");
    expect(row?.textContent).toContain("of $50");
    expect(row?.getAttribute("href")).toBe("/workspace/workspace_birchwood/sectors");
  });

  test("what it may do without asking: its commands, on the machine it works on", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana" });
    const commands = await screen.findByRole("switch", {
      name: "Run commands and write files on its machine",
    });
    await waitFor(() => expect(commands.getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByRole("link", { name: /^Where the work runs/ }).textContent).toContain("Studio Mac");
    await app.user.click(commands);
    expect(await screen.findByText("Command approval saved")).toBeDefined();
    const sent = app.server.calls.filter((call) => call.method === "setAgentCommandPolicy").at(-1)?.params;
    expect(sent).toMatchObject({ mode: "manual" });
  });

  test("a member sees what it may do without the switch", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    const commands = await screen.findByRole("switch", {
      name: "Run commands and write files on its machine",
    });
    expect(commands.hasAttribute("disabled")).toBe(true);
  });

  test("off any machine there is nothing to allow, and the work runs nowhere yet", async () => {
    await renderApp({ path: path("agt_tally"), signedInAs: "usr_jonas" });
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    await waitFor(() =>
      expect(screen.getByRole("link", { name: /^Where the work runs/ }).textContent).toContain("Nowhere yet"),
    );
    expect(screen.queryByRole("switch", { name: /Run commands/ }) === null).toBe(true);
  });

  test("a row opens its view in the address, and the way back closes it", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await app.user.click(await screen.findByRole("link", { name: /^Activity/ }));
    expect(app.address()).toBe(path("agt_scout", "activity"));
    expect(await screen.findByRole("list", { name: "Activity" })).toBeDefined();
    await app.user.click(screen.getByRole("link", { name: "Back to Scout" }));
    expect(app.address()).toBe(path("agt_scout"));
    expect(await screen.findByRole("heading", { level: 1, name: "Scout" })).toBeDefined();
  });

  test("an address from before the views opens what took its tab's place", async () => {
    await renderApp({ path: `${BASE}/agt_scout?tab=settings`, signedInAs: "usr_jonas" });
    expect(await screen.findByRole("form", { name: "Name and face" })).toBeDefined();
  });

  test("the memory page is the place with its memory open", async () => {
    const app = await renderApp({ path: `${BASE}/agt_scout/memory`, signedInAs: "usr_ana" });
    expect(await screen.findByRole("region", { name: "Memory" })).toBeDefined();
    await app.user.click(screen.getByRole("link", { name: "Back to Scout" }));
    expect(app.address()).toBe(path("agt_scout"));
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

  test("an archived agent says so, and its lab is gone", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana", server });
    expect(await screen.findByText(/This agent is archived/)).toBeDefined();
    expect(screen.queryByRole("link", { name: /^Lab/ }) === null).toBe(true);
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

  test("a member reads the model's name on the place, though their own list leaves its provider out", async () => {
    const server = newServer();
    for (const agent of server.agents)
      agent.harness = { ...agent.harness, model: "gemini-4-neon", modelLabel: "Gemini 4 Neon" };
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
    expect((await screen.findByRole("link", { name: /^Model/ })).textContent).toContain("Gemini 4 Neon");
    expect(app.server.calls.some((call) => call.method === "listModels")).toBe(false);
  });

  // The saved columns go through the server's own serializer, so the row is checked against what it really sends.
  test.each([
    ["claude_code", null, "Claude Code"],
    ["claude_code", "opus", "Claude Code · Opus"],
    ["antigravity", null, "Antigravity"],
    ["acp", null, "ACP Agent"],
    ["copilot", null, "GitHub Copilot"],
    ["hermes", null, "Hermes"],
    ["model", null, "GPT-6.2 Sol"],
    ["model", "opus", "GPT-6.2 Sol"],
  ] as const)(
    "on %s with %p saved for the runner, a member's model row reads %s",
    async (kind, saved, value) => {
      const { toAgent }: { toAgent: (row: object, viewerId: string, ...flags: boolean[]) => Agent } =
        await import(SERVER_AGENTS);
      const server = newServer();
      for (const agent of server.agents) {
        const row = { ...agent, model: "gpt-6.2-sol", harnessKind: kind, harnessModel: saved };
        const dates = { createdAt: new Date(agent.createdAt), archivedAt: null };
        const { model, harness } = toAgent(
          { ...row, ...dates, environmentId: null },
          "usr_iris",
          false,
          false,
        );
        Object.assign(agent, { model, harness });
      }
      await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris", server });
      expect((await screen.findByRole("link", { name: /^Model/ })).textContent).toBe(`Model${value}`);
    },
  );

  test("an agent on an ACP harness shows its localized name and runner_old reason in en and pt-BR", async () => {
    const setupServer = () => {
      const server = newServer();
      const tally = server.agents.find((agent) => agent.id === "agt_tally");
      if (tally !== undefined) {
        tally.harness = { ...tally.harness, kind: "antigravity", model: "", modelLabel: null };
      }
      server.agentWork.harnessReasons.set("agt_tally", "runner_old");
      return server;
    };

    const enApp = await renderApp({
      path: path("agt_tally", "model"),
      signedInAs: "usr_jonas",
      server: setupServer(),
    });
    expect(await screen.findByText(/It answers through Antigravity on a runner/)).toBeDefined();
    expect(screen.getByText("Antigravity requires a newer runner version.")).toBeDefined();
    enApp.unmount();

    await renderApp({
      path: path("agt_tally", "model"),
      signedInAs: "usr_jonas",
      languages: ["pt-BR"],
      server: setupServer(),
    });
    expect(await screen.findByText(/Ele responde pelo Antigravity num runner/)).toBeDefined();
    expect(screen.getByText("Antigravity precisa de uma versão mais nova do runner.")).toBeDefined();
  });
});

describe("the agent's skills", () => {
  test("whoever edits the agent turns a skill on", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: "Skills" });
    await app.user.click(within(list).getByRole("switch", { name: /Release notes/ }));
    expect(await screen.findByText("Release notes is on for this agent")).toBeDefined();
    expect(app.server.agentWork.extra(agentIn(app, "agt_scout")).skills.get("skl_release")).toBe(true);
  });

  test("a member sees which are on without the switches", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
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
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana", server });
    const catalog = await screen.findByRole("link", { name: "The workspace has no skills yet" });
    expect(catalog.getAttribute("href")).toBe("/workspace/workspace_birchwood/skills");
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
    const app = await renderApp({ path: path("agt_tally", "profile"), signedInAs: "usr_iris", server });
    expect(await screen.findByText(/As its owner you change/)).toBeDefined();
    expect((screen.getByLabelText("Name") as HTMLInputElement).readOnly).toBe(true);
    await app.user.click(screen.getByRole("radio", { name: "Only its owner" }));
    await app.user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    expect(agentIn(app, "agt_tally").audience.mode).toBe("owner");
    const sent = server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect(Object.keys(sent).sort()).toEqual(["agentId", "appearance", "audience", "workspaceId"]);
  });

  test("a new look shows in the preview and on the place once saved, and leaves nothing unsaved", async () => {
    const server = newServer();
    // Saved before bodies existed, with its keys in the order the database gives them back.
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.appearance = { eyes: "sleepy", adornment: "leaf", color: "moss" };
    const app = await renderApp({ path: path("agt_tally", "profile"), signedInAs: "usr_jonas", server });
    const part = async (name: string) => within(await screen.findByRole("group", { name }));
    const pressed = async (group: string, option: string) =>
      (await part(group)).getByRole("button", { name: option }).getAttribute("aria-pressed");
    const look = (sigil: Element | null) =>
      ["tone", "body", "eyes", "ink"].map((part) => sigil?.getAttribute(`data-${part}`));
    const preview = () => look(screen.getByRole("img", { name: "How the agent looks" }));
    const face = () => look(document.querySelector(".vr-identity .vr-sigil"));
    const unsaved = () => screen.queryByText("Unsaved changes") !== null;

    // Each saved value shows as the option it is drawn as, and nothing is waiting to be saved.
    expect(await pressed("Tile color", "Lime")).toBe("true");
    expect(await pressed("Eyes", "Sleepy")).toBe("true");
    expect(await pressed("Body", "Cat")).toBe("true");
    expect(await pressed("Ink", "Dark")).toBe("true");
    expect(unsaved()).toBe(false);
    expect(preview()).toEqual(["lima", "cat", "sleepy", "dark"]);

    // Picking another ink and going back leaves nothing to save.
    await app.user.click((await part("Ink")).getByRole("button", { name: "Light" }));
    expect(unsaved()).toBe(true);
    await app.user.click((await part("Ink")).getByRole("button", { name: "Dark" }));
    expect(unsaved()).toBe(false);

    await app.user.click((await part("Body")).getByRole("button", { name: "Ghost" }));
    await app.user.click((await part("Ink")).getByRole("button", { name: "Light" }));
    expect(preview()).toEqual(["lima", "ghost", "sleepy", "light"]);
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
    expect(unsaved()).toBe(false);
    // The place draws the face it was saved with.
    const saved = preview();
    await app.user.click(screen.getByRole("link", { name: "Back to Tally" }));
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    expect(face()).toEqual(saved);
  });

  test("Shuffle gives the agent another look, and saving it keeps the parts that are no longer drawn", async () => {
    const server = newServer();
    const earlier = { adornment: "leaf", mouth: "grin", extra: "tie" } as const;
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.appearance = { ...earlier, color: "moss", eyes: "sleepy" };
    const app = await renderApp({ path: path("agt_tally", "profile"), signedInAs: "usr_jonas", server });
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
    const app = await renderApp({ path: path("agt_scout", "profile"), signedInAs: "usr_iris" });
    await app.user.type(await screen.findByLabelText("Name"), "{Enter}");
    expect(app.server.calls.some((call) => call.method === "updateAgent")).toBe(false);
  });

  test("an archived agent's settings send nothing, even for an admin", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    const app = await renderApp({ path: path("agt_scout", "profile"), signedInAs: "usr_jonas", server });
    await app.user.type(await screen.findByLabelText("Name"), "{Enter}");
    expect(server.calls.some((call) => call.method === "updateAgent")).toBe(false);
  });
});

describe("the Principal Agent's settings", () => {
  const SETTINGS = "/workspace/workspace_birchwood/settings/agent";

  test("an admin finds the same place in the workspace's settings, rows and groups included", async () => {
    await renderApp({ path: SETTINGS, signedInAs: "usr_jonas" });
    const name = await screen.findByRole("heading", { level: 3, name: "Scout" });
    expect(name.closest("a")?.getAttribute("href")).toBe(`${SETTINGS}?view=profile`);
    expect(screen.getByRole("link", { name: /^Where the work runs/ }).getAttribute("href")).toBe(
      `${SETTINGS}?view=environment`,
    );
    expect(await screen.findByRole("list", { name: "Skills" })).toBeDefined();
    // Its own place is where people talk to it: no button for it here.
    expect(screen.queryByRole("button", { name: /Message Scout/ }) === null).toBe(true);
  });

  test("its views live in the address, and one it does not know opens the place", async () => {
    const app = await renderApp({ path: `${SETTINGS}?view=nothing`, signedInAs: "usr_jonas" });
    await screen.findByRole("heading", { level: 3, name: "Scout" });
    await app.user.click(screen.getByRole("link", { name: /^Activity/ }));
    expect(app.address()).toBe(`${SETTINGS}?view=activity`);
    expect(await screen.findByRole("list", { name: "Activity" })).toBeDefined();
  });

  test("the saved toast survives the form starting over before the agent comes back (R1)", async () => {
    const app = await renderApp({ path: `${SETTINGS}?view=profile`, signedInAs: "usr_jonas" });
    const form = await screen.findByRole("form", { name: "Name and face" });
    const agents = app.server.hold("listAgents");
    await app.user.clear(within(form).getByLabelText("Name"));
    await app.user.type(within(form).getByLabelText("Name"), "Kiln Bot");
    await app.user.click(within(form).getByRole("button", { name: "Save settings" }));
    // The agent comes back renamed first: the form starts over while the list of agents still loads.
    expect(await screen.findByRole("link", { name: "Back to Kiln Bot" })).toBeDefined();
    await waitFor(() => expect(screen.queryByText("Unsaved changes") === null).toBe(true));
    agents.release();
    expect(await screen.findByText("Settings saved")).toBeDefined();
  });

  test("its name and face neither name another Principal Agent nor archive it", async () => {
    const app = await renderApp({ path: `${SETTINGS}?view=profile`, signedInAs: "usr_jonas" });
    const form = await screen.findByRole("form", { name: "Name and face" });
    expect(within(form).getByText("Mentioned as @scout")).toBeDefined();
    await app.user.clear(within(form).getByLabelText("Name"));
    await app.user.type(within(form).getByLabelText("Name"), "Kiln Bot");
    await app.user.click(within(form).getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved")).toBeDefined();
    expect(agentIn(app, "agt_scout").name).toBe("Kiln Bot");
    expect(
      within(form)
        .getAllByRole("region")
        .map((region) => region.getAttribute("aria-label")),
    ).toEqual(["Name and face", "Who may talk to it"]);
    expect(
      within(form).queryByRole("button", { name: /Principal Agent|Remove the role|Archive/ }) === null,
    ).toBe(true);
    const sent = app.server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect("isPrimary" in sent).toBe(false);
  });

  test("a workspace without one says so", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    await renderApp({ path: SETTINGS, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("This workspace has no Principal Agent yet.")).toBeDefined();
  });

  test.each([
    ["/workspace/workspace_birchwood/agents", "usr_jonas"],
    ["/workspace/workspace_birchwood/agents/new", "usr_jonas"],
    ["/workspace/workspace_birchwood/agents", "usr_iris"],
  ])("the old team's address %s leads %s to the Principal Agent's own place", async (from, person) => {
    const app = await renderApp({ path: from, signedInAs: person });
    await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/agent"));
    expect(await screen.findByRole("textbox", { name: "Start a new thread" })).toBeDefined();
  });

  test("a non-admin owner of the Principal Agent cannot edit its audience, and saves appearance alone (A2)", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) {
      tally.isPrimary = true;
      tally.ownerUserId = "usr_iris";
    }
    const app = await renderApp({ path: path("agt_tally"), signedInAs: "usr_iris", server });
    await app.user.click(await screen.findByRole("heading", { level: 1, name: "Tally" }));
    const form = await screen.findByRole("form", { name: "Name and face" });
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
