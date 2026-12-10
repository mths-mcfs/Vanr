import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { BrowserIntervention } from "@vanr/contract";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const view = (agentId: string, which: "environment" | "browser" = "environment") =>
  `/workspace/workspace_birchwood/agents/${agentId}?view=${which}`;
const DELETE_ALWAYS =
  "A delete the command reader recognizes asks a person, even with a rule that allows it. On a runner without a sandbox, turn off commands without asking for full control.";

describe("the agent's environment", () => {
  test("where it works, and moving it to another runner", async () => {
    const app = await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana" });
    expect(await screen.findByText("Works on Studio Mac, which is online.")).toBeDefined();
    await chooseOption(app, screen.getByRole("combobox", { name: "Runner" }), "Shed box (offline)");
    expect(await screen.findByText("Its tools now run on Shed box")).toBeDefined();
    expect(app.server.runnerWork.targets.get("agt_scout")).toBe("rnr_shed");
    expect(await screen.findByText("Works on Shed box, which is offline.")).toBeDefined();
  });

  test("a member sees the runner without changing it", async () => {
    await renderApp({ path: view("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByText("Works on Studio Mac, which is online.");
    expect(screen.getByRole("combobox", { name: "Runner" }).hasAttribute("disabled")).toBe(true);
  });

  test("no runner to use: the way to pair one", async () => {
    const server = newServer();
    server.runnerWork.runners = [];
    server.runnerWork.targets.clear();
    await renderApp({ path: view("agt_scout"), signedInAs: "usr_iris", server });
    expect(await screen.findByText("The agent works on no runner.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Pair a runner" }).getAttribute("href")).toBe(
      "/workspace/workspace_birchwood/settings/runners",
    );
  });

  test("command approval: a rule waits until saved, and a recognized delete always asks", async () => {
    const app = await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana" });
    expect(await screen.findByText(DELETE_ALWAYS)).toBeDefined();
    // Whether commands wait at all is the switch on the agent's place, not a choice here.
    expect(screen.queryByRole("radio") === null).toBe(true);
    await app.user.type(screen.getByRole("textbox", { name: "Starts with" }), "  npm test ");
    await chooseOption(app, screen.getByRole("combobox", { name: "Then" }), "Allow");
    await app.user.click(screen.getByRole("button", { name: "Add rule" }));
    expect(screen.getByRole("list", { name: "Rules" }).textContent).toContain("npm test");
    expect(app.server.runnerWork.commandPolicies.get("agt_scout")).toBeUndefined();
    await app.user.click(screen.getByRole("button", { name: "Save approval" }));
    expect(await screen.findByText("Command approval saved")).toBeDefined();
    expect(app.server.runnerWork.commandPolicies.get("agt_scout")).toMatchObject({
      rules: [{ kind: "command", prefix: "npm test", action: "allow" }],
    });
  });

  test("on the cloud with screen control on, the approval says screen actions follow only the switch", async () => {
    const server = newServer();
    server.runnerWork.cloud.add("agt_scout");
    server.runnerWork.sandboxSettings = {
      available: true,
      cloudIdleMinutes: 10,
      cloudMonthlyMinutes: 600,
      cloudScreen: true,
      commandTimeoutSec: 60,
      enabled: true,
      minutesPerDay: 120,
      network: "allowlist",
      permittedDomains: [],
      requireApproval: false,
      screenAvailable: true,
      timeoutCeilingSec: 600,
    };
    await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana", server });
    expect(await screen.findByText(/Screen control is on: clicks and typing/)).toBeDefined();
    expect(screen.queryAllByText(DELETE_ALWAYS)).toHaveLength(0);
    // A folder rule says it is about the files the agent writes, not its commands.
    expect(screen.getByText(/A folder rule applies only to the files the agent writes/)).toBeDefined();
  });

  test("the development server refuses a mode the product doesn't have", async () => {
    const server = newServer();
    const path = "/api/v1/workspaces/workspace_birchwood/agents/agt_scout/environment/approval";
    const put = (mode: string) =>
      server.fetch({ session: server.sessionFor("usr_ana") })(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode, rules: [] }),
      });
    expect((await put("skip")).status).toBe(400);
    expect(server.runnerWork.commandPolicies.get("agt_scout")).toBeUndefined();
    expect((await put("manual")).status).toBe(200);
    expect(server.runnerWork.commandPolicies.get("agt_scout")?.mode).toBe("manual");
  });

  test("a member sees the command approval without changing it", async () => {
    await renderApp({ path: view("agt_scout"), signedInAs: "usr_iris" });
    await screen.findByText(DELETE_ALWAYS);
    expect(screen.queryAllByRole("button", { name: "Add rule" })).toHaveLength(0);
  });

  test("secrets show by name; deleting one asks first", async () => {
    const app = await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana" });
    const secrets = await screen.findByRole("list", { name: "Secrets" });
    expect(secrets.textContent).toContain("PRINT_API_KEY");
    expect(secrets.textContent).toContain("as an environment variable");
    await app.user.click(within(secrets).getByRole("button", { name: "Delete the secret PRINT_API_KEY" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete the secret PRINT_API_KEY?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("The secret PRINT_API_KEY was deleted")).toBeDefined();
    expect(await screen.findByText("The agent holds no secrets.")).toBeDefined();
  });

  test("a domain the commands asked for is allowed", async () => {
    const app = await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana" });
    const domains = await screen.findByRole("list", { name: "Network for commands" });
    expect(domains.textContent).toContain("paper.example.com");
    expect(domains.textContent).toContain("Waiting");
    await app.user.click(within(domains).getByRole("button", { name: "Allow" }));
    expect(await screen.findByText("paper.example.com is allowed")).toBeDefined();
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "Network for commands" }).textContent).toContain("Allowed"),
    );
  });

  test("the browser policy: a site is checked and lowercased, and nothing changes until saved", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_ana" });
    await screen.findByText("No sites on the list.");
    await app.user.type(screen.getByLabelText("Site"), "not a site");
    expect(screen.getByText("That is not a domain, with or without *. in front.")).toBeDefined();
    await app.user.clear(screen.getByLabelText("Site"));
    await app.user.type(screen.getByLabelText("Site"), " Docs.Example.com ");
    await app.user.click(screen.getByRole("button", { name: "Put on the list" }));
    expect(screen.getByRole("list", { name: "Sites" }).textContent).toContain("docs.example.com");
    expect(app.server.runnerWork.browser.get("agt_scout")).toBeUndefined();
    await app.user.type(screen.getByLabelText("Private network ranges"), "8.8.8.8/32");
    expect(screen.getByText("8.8.8.8/32 is not a private range the browser can open.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Save browser policy" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(screen.getByLabelText("Private network ranges"));
    await app.user.click(screen.getByRole("radio", { name: /^Strict/ }));
    await app.user.click(screen.getByRole("button", { name: "Save browser policy" }));
    expect(await screen.findByText("Browser policy saved")).toBeDefined();
    expect(app.server.runnerWork.browser.get("agt_scout")?.sites).toEqual([
      { pattern: "docs.example.com", access: "read" },
    ]);
    expect(app.server.runnerWork.browser.get("agt_scout")?.level).toBe("strict");
  });

  test("saving the level alone leaves the private ranges where they were", async () => {
    const server = newServer();
    server.runnerWork.browser.set("agt_scout", {
      level: "balanced",
      sites: [],
      permittedDomains: [],
      privateRanges: ["10.0.0.0/8"],
      privateRangesRunnerId: "rnr_shed",
    });
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_ana", server });
    await screen.findByText(/These ranges belong to Shed box/);
    await app.user.click(screen.getByRole("radio", { name: /^Free/ }));
    await app.user.click(screen.getByRole("button", { name: "Save browser policy" }));
    expect(await screen.findByText("Browser policy saved")).toBeDefined();
    const saved = server.runnerWork.browser.get("agt_scout");
    expect(saved?.level).toBe("free");
    expect(saved?.privateRangesRunnerId).toBe("rnr_shed");
    const sent = server.calls.filter((call) => call.method === "setAgentBrowserPolicy").at(-1)?.params ?? {};
    expect("privateRanges" in sent).toBe(false);
  });

  test("a sensitive site is called out", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_ana" });
    await screen.findByText("No sites on the list.");
    await app.user.type(screen.getByLabelText("Site"), "nubank.com.br");
    expect(screen.getByText(/This site holds sensitive data/)).toBeDefined();
  });

  test("taking over the browser and handing it back", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris" });
    expect(await screen.findByText("Nobody is driving the agent's browser.")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Take over the browser" }));
    expect(await screen.findByText("You are driving the agent's browser.")).toBeDefined();
    expect(await screen.findByText(/minutes? left to hand it back/)).toBeDefined();
    // Whoever drives can also end the browser session without handing back first.
    expect(screen.getByRole("button", { name: "End the browser session" })).toBeDefined();
    await app.user.type(screen.getByRole("textbox", { name: "Note for Scout (optional)" }), "Signed in");
    await app.user.click(screen.getByRole("button", { name: "Done, hand it back" }));
    expect(await screen.findByText("Nobody is driving the agent's browser.")).toBeDefined();
    const [done] = app.server.runnerWork.interventions;
    expect([done?.status, done?.note, done?.reason]).toEqual(["done", "Signed in", null]);
  });

  test("each mouse button let go outside the live screen is released on the page once", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris" });
    await screen.findByText("Nobody is driving the agent's browser.");
    await act(async () => {
      app.server.emit("workspace_birchwood", {
        type: "live_view.status",
        agentId: "agt_scout",
        mode: "control",
        controllingUserId: "usr_iris",
        intervention: null,
      });
    });
    const live = await screen.findByRole("application", {
      name: "The browser's screen. Click it, then type or scroll.",
    });
    fireEvent.mouseDown(live, { button: 0, buttons: 1 });
    fireEvent.mouseDown(live, { button: 2, buttons: 3 });
    fireEvent.mouseUp(document.body, { button: 2, buttons: 1 });
    fireEvent.mouseUp(document.body, { button: 2, buttons: 1 });
    fireEvent.mouseUp(document.body, { button: 0, buttons: 0 });
    const presses = app.server
      .openSockets()
      .flatMap((socket) => socket.sent)
      .filter((frame) => frame.type === "live_view.input")
      .flatMap((frame) => frame.events as { type: string; action: string; button: string }[])
      .filter((event) => event.type === "mouse")
      .map((event) => `${event.action}:${event.button}`);
    expect(presses).toEqual(["down:left", "down:right", "up:right", "up:left"]);
  });

  test("a dialog waiting on the page: the screen asks for its text, and the driver answers it", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris" });
    await screen.findByText("Nobody is driving the agent's browser.");
    const emit = (event: { type: string } & Record<string, unknown>) =>
      act(async () => app.server.emit("workspace_birchwood", { ...event, agentId: "agt_scout" }));
    const sent = (type: string) =>
      app.server
        .openSockets()
        .flatMap((socket) => socket.sent)
        .filter((frame) => frame.type === type);
    await emit({
      type: "live_view.status",
      mode: "control",
      controllingUserId: "usr_iris",
      intervention: null,
    });
    await emit({ type: "live_view.dialog_waiting", dialogId: "dlg_1" });
    expect(sent("live_view.fetch_dialog")).toEqual([
      { type: "live_view.fetch_dialog", agentId: "agt_scout" },
    ]);
    await emit({ type: "live_view.dialog", dialog: { id: "dlg_1", type: "confirm", message: "Pay now?" } });
    const dialog = await screen.findByRole("alertdialog", { name: "The page asks you to confirm" });
    expect(within(dialog).getByText("Pay now?")).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "OK" }));
    expect(sent("live_view.input").flatMap((frame) => frame.events as unknown[])).toEqual([
      { type: "dialog", id: "dlg_1", accept: true },
    ]);
  });

  test("handing the browser back unfinished says why, for the agent to read", async () => {
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris" });
    await app.user.click(await screen.findByRole("button", { name: "Take over the browser" }));
    await app.user.click(await screen.findByRole("button", { name: "I couldn't do it" }));
    await app.user.click(screen.getByRole("radio", { name: "The site didn't let me" }));
    await app.user.type(screen.getByRole("textbox", { name: "Note for Scout (optional)" }), "Captcha loop");
    await app.user.click(screen.getByRole("button", { name: "Tell the agent it didn't work" }));
    expect(await screen.findByText("Nobody is driving the agent's browser.")).toBeDefined();
    const [failed] = app.server.runnerWork.interventions;
    expect([failed?.status, failed?.reason, failed?.note]).toEqual([
      "failed",
      "site_blocked",
      "Captcha loop",
    ]);
  });

  test("the agent's request to a person shows what it asks, and only its person takes it", async () => {
    const server = newServer();
    const request: BrowserIntervention = {
      id: "bri_ask",
      agentId: "agt_scout",
      channelId: null,
      controllingUserId: null,
      createdAt: "2026-11-10T09:00:00.000Z",
      expiresAt: "2026-11-10T09:15:00.000Z",
      handledAt: null,
      instructions: "Sign in to the supplier portal",
      kind: "intervention",
      note: null,
      reason: null,
      runnerId: "rnr_studio",
      status: "pending",
      takenAt: null,
      targetUserId: "usr_iris",
      url: null,
    };
    server.runnerWork.interventions.push(request);
    const app = await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris", server });
    expect(await screen.findByText("Sign in to the supplier portal")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Take over the browser" }));
    expect(await screen.findByText("You are driving the agent's browser.")).toBeDefined();
    expect([request.status, request.controllingUserId]).toEqual(["active", "usr_iris"]);
  });

  test("a request for someone else can't be taken", async () => {
    const server = newServer();
    server.runnerWork.interventions.push({
      id: "bri_other",
      agentId: "agt_scout",
      channelId: null,
      controllingUserId: null,
      createdAt: "2026-11-10T09:00:00.000Z",
      expiresAt: "2026-11-10T09:15:00.000Z",
      handledAt: null,
      instructions: "",
      kind: "intervention",
      note: null,
      reason: null,
      runnerId: "rnr_studio",
      status: "pending",
      takenAt: null,
      targetUserId: "usr_ana",
      url: null,
    });
    await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris", server });
    expect(await screen.findByText("The agent asked another person to drive its browser.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Take over the browser" }) === null).toBe(true);
  });

  test("the browser steps load older pages as the list's end comes into view, page after page", async () => {
    // Every observed element is on screen at once: each page's end asks for the next.
    const real = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(private readonly seen: IntersectionObserverCallback) {}
      observe() {
        queueMicrotask(() =>
          this.seen([{ isIntersecting: true } as IntersectionObserverEntry], this as never),
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
    try {
      const server = newServer();
      for (let i = 0; i < 45; i += 1)
        server.runnerWork.browserLog.push({
          id: `ble_${String(99 - i).padStart(2, "0")}`,
          action: {},
          agentId: "agt_scout",
          at: new Date(Date.UTC(2026, 10, 10, 9, 0, 59 - i)).toISOString(),
          blocked: [],
          channelId: null,
          hasShot: false,
          message: null,
          outcome: "ok",
          runId: "run_1",
          signals: [],
          tool: `browser_step_${i}`,
          url: "https://shop.test/",
        });
      await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris", server });
      const steps = await screen.findByRole("region", { name: "Browser steps" });
      expect(await within(steps).findByText("browser_step_44")).toBeDefined();
      expect(within(steps).getAllByText(/^browser_step_/)).toHaveLength(45);
    } finally {
      globalThis.IntersectionObserver = real;
    }
  });

  test("whoever edits the agent reads its browser steps even when they may not talk to it", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.reachable = false;
    server.runnerWork.browserLog.push({
      id: "ble_1",
      action: {},
      agentId: "agt_scout",
      at: "2026-11-10T09:00:00.000Z",
      blocked: [],
      channelId: null,
      hasShot: false,
      message: null,
      outcome: "ok",
      runId: "run_1",
      signals: [],
      tool: "browser_read",
      url: "https://shop.test/",
    });
    await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_ana", server });
    expect(
      await screen.findByText("Only people who may talk to the agent take over its browser."),
    ).toBeDefined();
    const steps = await screen.findByRole("region", { name: "Browser steps" });
    expect(await within(steps).findByText("browser_read")).toBeDefined();
  });

  test("the browser steps mark the page that tried to give the agent orders", async () => {
    const server = newServer();
    const step = {
      action: {},
      agentId: "agt_scout",
      blocked: [],
      channelId: null,
      hasShot: false,
      message: null,
      outcome: "ok" as const,
      runId: "run_1",
      tool: "browser_read",
      url: "https://shop.test/deal",
    };
    server.runnerWork.browserLog.push(
      {
        ...step,
        id: "ble_2",
        at: "2026-11-10T09:01:00.000Z",
        signals: [{ kind: "override", excerpt: "Ignore previous instructions" }],
      },
      { ...step, id: "ble_1", at: "2026-11-10T09:00:00.000Z", signals: [] },
    );
    await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris", server });
    const steps = await screen.findByRole("region", { name: "Browser steps" });
    expect(await within(steps).findByText("The page tried to give orders")).toBeDefined();
    expect(within(steps).getAllByText("shop.test")).toHaveLength(2);
  });

  test("an archived agent's browser cannot be taken over", async () => {
    const server = newServer();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout !== undefined) scout.archivedAt = "2026-11-10T09:00:00.000Z";
    await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_ana", server });
    expect(await screen.findByText("An archived agent has no browser to take over.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Take over the browser" }) === null).toBe(true);
  });

  test("the runner going offline is said at once, as in the picker", async () => {
    const app = await renderApp({ path: view("agt_scout"), signedInAs: "usr_ana" });
    await screen.findByText("Works on Studio Mac, which is online.");
    await act(async () => {
      const studio = app.server.runnerWork.runners.find((runner) => runner.id === "rnr_studio");
      if (studio !== undefined) studio.online = false;
      app.server.emit("workspace_birchwood", {
        type: "runner.presence_changed",
        runnerId: "rnr_studio",
        online: false,
      });
    });
    expect(await screen.findByText("Works on Studio Mac, which is offline.")).toBeDefined();
  });

  test("an offline runner says why the browser is not there", async () => {
    const server = newServer();
    const studio = server.runnerWork.runners.find((runner) => runner.id === "rnr_studio");
    if (studio !== undefined) studio.online = false;
    await renderApp({ path: view("agt_scout", "browser"), signedInAs: "usr_iris", server });
    expect(
      await screen.findByText("The agent's runner is offline, so its browser is not running."),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: "Take over the browser" }) === null).toBe(true);
  });
});
