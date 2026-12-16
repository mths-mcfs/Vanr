import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";

const SECTION = "/workspace/workspace_birchwood/settings/runners";
const page = (runnerId: string) => `/workspace/workspace_birchwood/settings/runners/${runnerId}`;

describe("the runners section", () => {
  test("a row per machine with its state in plain words, and connecting another one", async () => {
    const app = await renderApp({ path: SECTION, signedInAs: "usr_iris" });
    const list = await screen.findByRole("list", { name: "Runners" });
    const rows = within(list)
      .getAllByRole("link")
      .map((row) => row.textContent);
    expect(rows).toEqual(["Studio MacOnline", "Shed boxOffline"]);
    await app.user.click(screen.getByRole("button", { name: "Connect a machine" }));
    await screen.findByRole("heading", { name: "Connect a machine" });
    expect(app.address()).toBe("/connect");
  });

  test("a machine seen before says when", async () => {
    const server = newServer();
    const shed = server.runnerWork.runners.find((runner) => runner.id === "rnr_shed");
    if (shed !== undefined) shed.lastOnlineAt = new Date(TEST_NOW.getTime() - 2 * 86_400_000).toISOString();
    await renderApp({ path: SECTION, signedInAs: "usr_iris", server });
    const list = await screen.findByRole("list", { name: "Runners" });
    expect(within(list).getByRole("link", { name: /Shed box/ }).textContent).toContain(
      "Last seen 2 days ago",
    );
  });

  test("a runner paired elsewhere shows up without a reload", async () => {
    const app = await renderApp({ path: SECTION, signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: "Runners" });
    await act(async () => {
      app.server.runnerWork.runners.push(
        app.server.runnerWork.runner("rnr_new", "Attic", "usr_jonas", "Jonas Lind", true, []),
      );
      app.server.emit("workspace_birchwood", { type: "runner.paired", runnerId: "rnr_new" });
    });
    await waitFor(() =>
      expect(within(screen.getByRole("list", { name: "Runners" })).getAllByRole("listitem")).toHaveLength(3),
    );
  });

  test("no runners: what a runner is, and the way to connect one", async () => {
    const server = newServer();
    server.runnerWork.runners = [];
    await renderApp({ path: SECTION, signedInAs: "usr_iris", server });
    expect(await screen.findByText("No runners yet")).toBeDefined();
    expect(screen.getByRole("button", { name: "Connect a machine" })).toBeDefined();
  });
});

describe("a runner's page", () => {
  test("what the machine is, where it works and what it may run", async () => {
    await renderApp({ path: page("rnr_studio"), signedInAs: "usr_iris" });
    const name = await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    expect(name.parentElement?.textContent).toContain(
      "rnr_studio.local, paired by Ana Beatriz Souza. Online.",
    );
    expect(screen.getByText("darwin arm64")).toBeDefined();
    const tools = screen.getByRole("list", { name: "What it may run" });
    expect(within(tools).getByRole("switch", { name: "Codex" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("group", { name: "Work" }).textContent).toContain("Scout");
    // Someone who may not manage it only reads it.
    expect(within(tools).getByRole("switch", { name: "Commands" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Rename" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Stop using this machine" }) === null).toBe(true);
  });

  test("whoever may manage it renames it, turns a tool off and moves the work", async () => {
    const app = await renderApp({ path: page("rnr_studio"), signedInAs: "usr_ana" });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    await app.user.click(screen.getByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename" });
    await app.user.clear(within(dialog).getByLabelText("Name"));
    await app.user.type(within(dialog).getByLabelText("Name"), "Studio");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Runner renamed")).toBeDefined();
    await screen.findByRole("heading", { level: 1, name: "Studio" });
    await app.user.click(screen.getByRole("switch", { name: "Commands" }));
    expect(await screen.findByText("Commands is off on this runner")).toBeDefined();
    expect(app.server.runnerWork.runners[0]?.access.tools.commands).toBe(false);
    await chooseOption(app, screen.getByRole("combobox", { name: "Move the work to" }), "Shed box");
    await app.user.click(screen.getByRole("button", { name: "Move" }));
    expect(await screen.findByText("1 agent was moved")).toBeDefined();
    expect(app.server.runnerWork.targets.get("agt_scout")).toBe("rnr_shed");
  });

  test("whoever may manage it stops using it after asking, and then it can be removed", async () => {
    const app = await renderApp({ path: page("rnr_shed"), signedInAs: "usr_jonas" });
    await screen.findByRole("heading", { level: 1, name: "Shed box" });
    // A machine in use offers only to stop using it: removing comes after.
    expect(screen.queryByRole("button", { name: "Remove this machine" }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Stop using this machine" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Stop using Shed box?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Stop using it" }));
    expect(await screen.findByText("Shed box is no longer in use")).toBeDefined();
    const name = await screen.findByRole("heading", { level: 1, name: "Shed box" });
    await waitFor(() => expect(name.parentElement?.textContent).toContain("No longer in use."));
    expect(screen.queryByRole("button", { name: "Stop using this machine" }) === null).toBe(true);
    // The tools of a machine no longer in use cannot be changed.
    expect(screen.getByRole("switch", { name: "Commands" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Remove this machine" })).toBeDefined();
  });

  test("removing a machine no longer in use asks first and goes back to the list", async () => {
    const server = newServer();
    const shed = server.runnerWork.runners.find((runner) => runner.id === "rnr_shed");
    if (shed !== undefined) shed.revokedAt = TEST_NOW.toISOString();
    const app = await renderApp({ path: page("rnr_shed"), signedInAs: "usr_jonas", server });
    await app.user.click(await screen.findByRole("button", { name: "Remove this machine" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Shed box?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await screen.findByRole("list", { name: "Runners" });
    expect(app.address()).toBe(SECTION);
  });

  test("a member who paired a runner manages it but does not move the work", async () => {
    const server = newServer();
    const shed = server.runnerWork.runners.find((runner) => runner.id === "rnr_shed");
    if (shed !== undefined) Object.assign(shed, { pairedByUserId: "usr_iris", pairedByName: "Íris Valença" });
    server.runnerWork.targets.set("agt_tally", "rnr_shed");
    await renderApp({ path: page("rnr_shed"), signedInAs: "usr_iris", server });
    await screen.findByRole("heading", { level: 1, name: "Shed box" });
    expect(screen.getByRole("button", { name: "Rename" })).toBeDefined();
    expect(screen.getByRole("group", { name: "Work" }).textContent).toContain("Tally");
    expect(screen.queryByRole("form", { name: "Move" }) === null).toBe(true);
  });

  test("a dialog opened on one runner does not stay open on a runner of another workspace", async () => {
    const server = newServer();
    server.runnerWork.runners.push(
      server.runnerWork.runner(
        "rnr_night",
        "Studio Mac",
        "usr_jonas",
        "Jonas Lind",
        true,
        [],
        "workspace_nightshift",
      ),
    );
    // Night Shift's runners are already in the cache, so the switch shows no loading screen in between.
    const night = "/workspace/workspace_nightshift/settings/runners/rnr_night";
    const app = await renderApp({ path: night, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    await act(() =>
      app.runtime.router.navigate({ to: "/workspace/workspace_birchwood/settings/runners/rnr_studio" }),
    );
    await app.user.click(await screen.findByRole("button", { name: "Stop using this machine" }));
    await screen.findByRole("alertdialog", { name: "Stop using Studio Mac?" });
    // Ana is only a member of Night Shift, where another runner has the same name.
    await act(() => app.runtime.router.navigate({ to: night }));
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(screen.queryByRole("button", { name: "Stop using this machine" }) === null).toBe(true);
  });

  test("a runner that is not there says so", async () => {
    await renderApp({ path: page("rnr_gone"), signedInAs: "usr_iris" });
    expect(await screen.findByText("No such runner")).toBeDefined();
  });

  test("legacy runner without optional ACP fields stays clean with only the four base tools", async () => {
    const server = newServer();
    const studio = server.runnerWork.runners.find((runner) => runner.id === "rnr_studio");
    if (studio !== undefined) {
      studio.access = {
        folders: [],
        tools: { browser: true, claude: true, codex: false, commands: true, copilot: false },
      };
      studio.cli = {};
      studio.executors = ["claude_code"];
    }
    await renderApp({ path: page("rnr_studio"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    const tools = screen.getByRole("list", { name: "What it may run" });
    const switches = within(tools).getAllByRole("switch");
    expect(switches).toHaveLength(4);
    for (const label of [
      "Antigravity",
      "ACP Agent",
      "OpenCode",
      "Cursor",
      "Cline",
      "GitHub Copilot",
      "Hermes",
    ]) {
      expect(within(tools).queryByRole("switch", { name: label })).toBeNull();
    }
  });

  test("reports all seven ACP/CLI harnesses with version and login status in en and pt-BR", async () => {
    const setupServer = () => {
      const server = newServer();
      const studio = server.runnerWork.runners.find((runner) => runner.id === "rnr_studio");
      if (studio !== undefined) {
        studio.access = {
          folders: [],
          tools: {
            browser: true,
            claude: true,
            codex: true,
            commands: true,
            antigravity: true,
            acp: true,
            opencode: true,
            cursor: true,
            cline: false,
            copilot: true,
            hermes: true,
          },
        };
        studio.executors = ["claude_code", "antigravity", "acp", "opencode", "cursor", "copilot", "hermes"];
        studio.cli = {
          claude_code: { version: "2.1.4", login: "subscription", plan: "max" },
          antigravity: { version: "1.3.0", login: "subscription", plan: "pro" },
          acp: { version: "0.9.0", login: "configured", plan: null },
          opencode: { version: "0.5.1", login: "subscription", plan: null },
          cursor: { version: "1.1.0", login: "api_key", plan: null },
          cline: { version: "3.2.0", login: "none", plan: null },
          copilot: { version: "0.4.0", login: "unknown", plan: null },
          hermes: { version: "", login: "configured", plan: null },
        };
      }
      return server;
    };

    const enApp = await renderApp({ path: page("rnr_studio"), signedInAs: "usr_ana", server: setupServer() });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    const enTools = screen.getByRole("list", { name: "What it may run" });
    expect(within(enTools).getAllByRole("switch")).toHaveLength(11);
    expect(within(enTools).getByRole("switch", { name: "Claude Code" }).closest("li")?.textContent).toContain(
      "2.1.4 · Subscription (max)",
    );
    expect(within(enTools).getByRole("switch", { name: "Antigravity" }).closest("li")?.textContent).toContain(
      "1.3.0 · Subscription (pro)",
    );
    expect(within(enTools).getByRole("switch", { name: "ACP Agent" }).closest("li")?.textContent).toContain(
      "0.9.0 · Configured",
    );
    expect(within(enTools).getByRole("switch", { name: "OpenCode" }).closest("li")?.textContent).toContain(
      "0.5.1 · Subscription",
    );
    expect(within(enTools).getByRole("switch", { name: "Cursor" }).closest("li")?.textContent).toContain(
      "1.1.0 · API key",
    );
    const clineSwitch = within(enTools).getByRole("switch", { name: "Cline" });
    expect(clineSwitch.getAttribute("aria-checked")).toBe("false");
    expect(clineSwitch.hasAttribute("disabled")).toBe(true);
    expect(clineSwitch.closest("li")?.textContent).toContain("3.2.0 · Not signed in");
    expect(
      within(enTools).getByRole("switch", { name: "GitHub Copilot" }).closest("li")?.textContent,
    ).toContain("0.4.0 · Status unknown");
    expect(within(enTools).getByRole("switch", { name: "Hermes" }).closest("li")?.textContent).toContain(
      "Configured",
    );
    enApp.unmount();

    await renderApp({
      path: page("rnr_studio"),
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
      server: setupServer(),
    });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    const ptTools = screen.getByRole("list", { name: "O que pode rodar" });
    expect(within(ptTools).getAllByRole("switch")).toHaveLength(11);
    expect(within(ptTools).getByRole("switch", { name: "Antigravity" }).closest("li")?.textContent).toContain(
      "1.3.0 · Assinatura (pro)",
    );
    expect(within(ptTools).getByRole("switch", { name: "Agente ACP" }).closest("li")?.textContent).toContain(
      "0.9.0 · Configurado",
    );
    expect(within(ptTools).getByRole("switch", { name: "OpenCode" }).closest("li")?.textContent).toContain(
      "0.5.1 · Assinatura",
    );
    expect(within(ptTools).getByRole("switch", { name: "Cursor" }).closest("li")?.textContent).toContain(
      "1.1.0 · Chave de API",
    );
    expect(within(ptTools).getByRole("switch", { name: "Cline" }).closest("li")?.textContent).toContain(
      "3.2.0 · Não conectado",
    );
    expect(
      within(ptTools).getByRole("switch", { name: "GitHub Copilot" }).closest("li")?.textContent,
    ).toContain("0.4.0 · Status desconhecido");
    expect(within(ptTools).getByRole("switch", { name: "Hermes" }).closest("li")?.textContent).toContain(
      "Configurado",
    );
  });

  test("disabling an ACP harness persists across reload and leaves it off", async () => {
    const server = newServer();
    const studio = server.runnerWork.runners.find((runner) => runner.id === "rnr_studio");
    if (studio !== undefined) {
      studio.access = {
        folders: [],
        tools: { browser: true, claude: true, codex: false, commands: true, acp: true, antigravity: true },
      };
      studio.executors = ["claude_code", "acp", "antigravity"];
      studio.cli = {
        acp: { version: "0.9.0", login: "configured", plan: null },
        antigravity: { version: "1.3.0", login: "subscription", plan: null },
      };
    }

    const app = await renderApp({ path: page("rnr_studio"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    const tools = screen.getByRole("list", { name: "What it may run" });
    const acpSwitch = within(tools).getByRole("switch", { name: "ACP Agent" });
    expect(acpSwitch.getAttribute("aria-checked")).toBe("true");

    await app.user.click(acpSwitch);
    expect(await screen.findByText("ACP Agent is off on this runner")).toBeDefined();
    expect(server.runnerWork.runners[0]?.access.tools.acp).toBe(false);
    await waitFor(() => {
      const updated = within(screen.getByRole("list", { name: "What it may run" })).getByRole("switch", {
        name: "ACP Agent",
      });
      expect(updated.getAttribute("aria-checked")).toBe("false");
      expect(updated.hasAttribute("disabled")).toBe(true);
    });

    // Reload the runner page and confirm the disabled state persisted.
    app.unmount();
    await renderApp({ path: page("rnr_studio"), signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Studio Mac" });
    const reloadedTools = screen.getByRole("list", { name: "What it may run" });
    const reloadedAcp = within(reloadedTools).getByRole("switch", { name: "ACP Agent" });
    expect(reloadedAcp.getAttribute("aria-checked")).toBe("false");
    expect(reloadedAcp.hasAttribute("disabled")).toBe(true);
    expect(
      within(reloadedTools).getByRole("switch", { name: "Antigravity" }).getAttribute("aria-checked"),
    ).toBe("true");
  });
});
