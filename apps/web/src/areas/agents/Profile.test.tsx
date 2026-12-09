import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import type { Agent, AgentAppearance, AgentHarness } from "@vanr/contract";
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

  test("the overview: where it works, its owner and what it did lately", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    const where = await screen.findByRole("list", { name: "Channels it is in" });
    expect(within(where).getByRole("link", { name: "#general" })).toBeDefined();
    await waitFor(() => expect(screen.getByText("Owner: Ana Beatriz Souza")).toBeDefined());
    const lately = await screen.findByRole("list", { name: "Lately" });
    expect(lately.textContent).toContain("Summarized the print queue");
  });

  test("its owner sets when it speaks in each channel and whether it drafts first; others only read it", async () => {
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_ana" });
    const where = await screen.findByRole("list", { name: "Channels it is in" });
    await chooseOption(
      app,
      within(where).getByRole("combobox", { name: "When it speaks in #general" }),
      "Every message",
    );
    await waitFor(() =>
      expect(
        app.server.calls.filter((call) => call.method === "setAgentChannels").at(-1)?.params.channels,
      ).toEqual([{ channelId: "ch_general", replyMode: "auto", draftFirst: false }]),
    );
    await app.user.click(within(where).getByRole("checkbox", { name: "Private draft first" }));
    await waitFor(() =>
      expect(
        app.server.calls.filter((call) => call.method === "setAgentChannels").at(-1)?.params.channels,
      ).toEqual([{ channelId: "ch_general", replyMode: "auto", draftFirst: true }]),
    );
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
    await screen.findByRole("list", { name: "Channels it is in" });
    expect(screen.queryByText(/private draft/i) === null).toBe(true);
  });

  test("whoever may not change the agent reads its mode in each channel", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    const where = await screen.findByRole("list", { name: "Channels it is in" });
    expect(within(where).queryByRole("combobox") === null).toBe(true);
  });

  test("the month's spend shows only to whoever may view usage", async () => {
    await renderApp({ path: path("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: "Channels it is in" });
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

/**
 * Scout on Claude Code, on a runner its viewer paired. The fake server only runs the model harness, so the runtime's
 * two calls are answered here, with Claude Code's real list (its default comes as an empty model). `hold` keeps the
 * next save's answer back until its release, the state already saved.
 */
function onClaudeCode(server: ReturnType<typeof newServer>) {
  const saved = { model: "" };
  const bodies: unknown[] = [];
  let gate: Promise<void> | undefined;
  const defaults = { value: "", label: "Default", recommended: true };
  const view = (): AgentHarness => ({
    harness: "claude_code",
    environment: "rnr_laptop",
    fallback: false,
    resolvedModel: saved.model,
    options: [
      { kind: "model", available: true, reason: null, defaultModel: "claude-haiku-5-5", models: [] },
      {
        kind: "claude_code",
        available: true,
        reason: null,
        defaultModel: "",
        models: [
          defaults,
          { value: "opus", label: "Opus" },
          { value: "sonnet", label: "Sonnet" },
          { value: "haiku", label: "Haiku" },
        ],
      },
      { kind: "codex", available: false, reason: "not_installed", defaultModel: "", models: [defaults] },
    ],
    runners: [],
  });
  const fetch = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetch(jar);
    return async (url, init) => {
      if (!new URL(url, "https://vanr.test").pathname.endsWith("/agents/agt_scout/runtime"))
        return inner(url, init);
      if (init.method !== "PUT") return Response.json(view());
      const body = JSON.parse(String(init.body)) as { model?: string };
      bodies.push(body);
      saved.model = body.model ?? saved.model;
      const answer = view();
      await gate;
      return Response.json(answer);
    };
  };
  return {
    bodies,
    hold: () => {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

describe("the harness and the model", () => {
  test("a runner's harness offers its default model once, under the harness's name", async () => {
    const server = newServer();
    onClaudeCode(server);
    const app = await renderApp({ path: path("agt_scout", "harness"), signedInAs: "usr_jonas", server });
    const model = await screen.findByRole("combobox", { name: "Model" });
    expect(model.textContent).toBe("The harness's default");
    await app.user.click(model);
    const options = await screen.findAllByRole("option");
    expect(options.map((each) => each.textContent)).toEqual([
      "The harness's default",
      "Opus",
      "Sonnet",
      "Haiku",
    ]);
  });

  test("saving Opus says so, though the new model reaches the screen before the save's answer", async () => {
    const server = newServer();
    const { bodies, hold } = onClaudeCode(server);
    const app = await renderApp({ path: path("agt_scout", "harness"), signedInAs: "usr_jonas", server });
    const release = hold();
    await chooseOption(app, await screen.findByRole("combobox", { name: "Model" }), "Opus");
    await waitFor(() => expect(bodies).toEqual([{ harness: "claude_code", model: "opus" }]));
    // Another screen's refresh reads the saved model while this save still waits for its answer.
    await act(() => app.runtime.queryClient.invalidateQueries());
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Model" }).textContent).toBe("Opus"));
    await act(async () => release());
    expect(await screen.findByText("Harness saved")).toBeDefined();
    expect(screen.getByRole("combobox", { name: "Model" }).textContent).toBe("Opus");
  });

  test("an admin changes the model; a harness that cannot run here says why", async () => {
    const app = await renderApp({ path: path("agt_scout", "harness"), signedInAs: "usr_jonas" });
    const claude = await screen.findByRole("radio", { name: /Claude Code/ });
    expect(claude.hasAttribute("disabled") || claude.getAttribute("data-disabled") !== null).toBe(true);
    expect(screen.getAllByText("The agent has no runner yet.").length).toBeGreaterThan(0);
    await chooseOption(app, screen.getByRole("combobox", { name: "Model" }), "Claude Opus 5.5");
    expect(await screen.findByText("Harness saved")).toBeDefined();
    expect(agentIn(app, "agt_scout").model).toBe("claude-opus-5-5");
  });

  test("a member sees the choices locked", async () => {
    await renderApp({ path: path("agt_scout", "harness"), signedInAs: "usr_iris" });
    expect(await screen.findByText("Only admins change the harness and the model.")).toBeDefined();
    expect(screen.getByRole("radio", { name: /^Model/ }).hasAttribute("disabled")).toBe(true);
  });

  test("only the models its key runs are offered, none without a key, and the saved one keeps its name", async () => {
    const server = newServer();
    for (const agent of server.agents) {
      agent.model = "gpt-6.2-sol";
      agent.harness = { ...agent.harness, model: "gpt-6.2-sol", modelLabel: "GPT-6.2 Sol" };
    }
    const offered = async (name = "GPT-6.2 Sol") => {
      const app = await renderApp({ path: path("agt_scout", "harness"), signedInAs: "usr_jonas", server });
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
    expect(screen.queryByRole("button", { name: "Archive Tally" }) === null).toBe(true);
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

  test("an admin archives an agent after confirming", async () => {
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas" });
    await app.user.click(await screen.findByRole("button", { name: "Archive Tally" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Archive Tally?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Archive Tally" }));
    await screen.findByRole("heading", { level: 1, name: "Agents" });
    expect(app.address()).toBe(BASE);
    expect(agentIn(app, "agt_tally").archivedAt === null).toBe(false);
  });
});

describe("the Principal Agent", () => {
  test("its cover says so, and its settings say what it does, to a member who can't change it", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.isPrimary = true;
    await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    const cover = document.querySelector(".agent-cover");
    expect(cover?.textContent).toContain("Principal Agent");
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    expect(within(section).getByText(/This agent coordinates the work/)).toBeDefined();
    expect(within(section).queryByRole("button") === null).toBe(true);
  });

  test("a member sees no Principal Agent section on an ordinary agent", async () => {
    await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_iris" });
    await screen.findByRole("region", { name: "Settings" });
    expect(screen.queryByRole("region", { name: "Principal Agent" }) === null).toBe(true);
  });

  test("an admin names it after confirming, and the change asks only for the role", async () => {
    const server = newServer();
    for (const agent of server.agents) agent.isPrimary = false;
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas", server });
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    const button = within(section).getByRole("button", { name: "Make Tally the Principal Agent" });
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    await app.user.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Make Tally the Principal Agent?" });
    expect(within(dialog).getByText(/goes back to being a regular one/)).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Make Tally the Principal Agent" }));
    expect(await screen.findByText("Tally is now the Principal Agent")).toBeDefined();
    const sent = app.server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect(sent.isPrimary).toBe(true);
    expect(Object.keys(sent).sort()).toEqual(["agentId", "isPrimary", "workspaceId"]);
  });

  test("a non-admin owner of the Principal Agent cannot edit its audience or channels, and saves appearance alone (A2)", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) {
      tally.isPrimary = true;
      tally.ownerUserId = "usr_iris";
    }
    const app = await renderApp({ path: path("agt_tally"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Tally" });
    const where = screen.getByRole("region", { name: "Channels it is in" });
    expect(within(where).queryByRole("combobox") === null).toBe(true);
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

  test("replacing an existing Principal Agent names who loses the role and invalidates its cached profile (S3, A5, A8)", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.isPrimary = true;
    const app = await renderApp({ path: path("agt_scout"), signedInAs: "usr_jonas", server });
    await screen.findByRole("heading", { level: 1, name: "Scout" });
    const scoutQuery = () =>
      app.runtime.queryClient.getQueryCache().findAll({
        predicate: (query) =>
          query.queryKey[2] === "getAgent" &&
          (query.queryKey[3] as { agentId?: string } | undefined)?.agentId === "agt_scout",
      })[0];
    expect(scoutQuery()?.state.isInvalidated).toBe(false);
    await act(() => app.runtime.router.navigate({ to: path("agt_tally", "settings") }));
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    const button = within(section).getByRole("button", { name: "Make Tally the Principal Agent" });
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    await app.user.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Make Tally the Principal Agent?" });
    expect(within(dialog).getByText(/Scout will go back to being a regular agent/)).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Make Tally the Principal Agent" }));
    expect(await screen.findByText("Tally is now the Principal Agent")).toBeDefined();
    expect(scoutQuery()?.state.isInvalidated).toBe(true);
  });

  test("promoting waits for the agent list so the confirmation names the outgoing Principal (S5)", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.isPrimary = true;
    const held = server.hold("listAgents");
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas", server });
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    const button = within(section).getByRole("button", { name: "Make Tally the Principal Agent" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    await app.user.click(button);
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    held.release();
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    await app.user.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Make Tally the Principal Agent?" });
    expect(within(dialog).getByText(/Scout will go back to being a regular agent/)).toBeDefined();
  });

  test("cancelling the promotion dialog does not submit if Confirm is triggered during close (S6)", async () => {
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas" });
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    const button = within(section).getByRole("button", { name: "Make Tally the Principal Agent" });
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    await app.user.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Make Tally the Principal Agent?" });
    const confirm = within(dialog).getByRole("button", { name: "Make Tally the Principal Agent" });
    confirm.focus();
    await app.user.keyboard("{Escape}");
    confirm.click();
    expect(app.server.calls.filter((call) => call.method === "updateAgent")).toHaveLength(0);
  });

  test("an admin may take the role away from the agent that holds it", async () => {
    const server = newServer();
    const tally = server.agents.find((agent) => agent.id === "agt_tally");
    if (tally !== undefined) tally.isPrimary = true;
    const app = await renderApp({ path: path("agt_tally", "settings"), signedInAs: "usr_jonas", server });
    const section = await screen.findByRole("region", { name: "Principal Agent" });
    await app.user.click(within(section).getByRole("button", { name: "Remove the role from Tally" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove the Principal Agent role from Tally?",
    });
    await app.user.click(within(dialog).getByRole("button", { name: "Remove the role from Tally" }));
    expect(await screen.findByText("Tally is no longer the Principal Agent")).toBeDefined();
    const sent = server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params ?? {};
    expect(sent.isPrimary).toBe(false);
  });
});
