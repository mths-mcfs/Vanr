// The Access section of the settings, against the fake server.
// Birchwood's Principal Agent is Scout (Ledger and Tally are left from before and not shown), with one
// workspace connection, "Team Linear". Its sectors come from the sectors area's fake: Print (granted the
// ledger data source), Support (paused), Shipping (nothing granted) and Wholesale (archived). Jonas is an
// admin, Íris a member.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, newTestRuntime, renderApp } from "../../../../test/app.tsx";
import { blurOnDisable } from "../../../../test/focus.ts";
import { FakeSectors } from "../../sectors/fake-sectors.test.ts";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/access`;
const LINEAR = "con_github";

/** The Principal Agent's group: its "everything" switch, then a level per connection. */
const agentGroup = () => screen.findByRole("group", { name: "Scout" });
const everything = async () => within(await agentGroup()).findByRole("switch", { name: "Everything" });
const level = async () =>
  within(await agentGroup()).findByRole("combobox", { name: "What Scout may do in Team Linear" });

describe("the Principal Agent's access", () => {
  test("only the Principal Agent shows, and its other rules are one link away", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    const group = await agentGroup();
    expect(screen.queryByRole("group", { name: "Ledger" }) === null).toBe(true);
    expect(screen.queryByRole("group", { name: "Tally" }) === null).toBe(true);
    expect(
      within(group)
        .getByRole("link", { name: "Channel rules, mailboxes and databases" })
        .getAttribute("href"),
    ).toBe(`/workspace/${WS}/settings/agent`);
  });

  test("a member is kept out of the section", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_iris" });
    expect(await screen.findByText("This section is for admins")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Scout" }) === null).toBe(true);
  });

  test("an admin sets how far the agent reaches into a connection; other scopes stay", async () => {
    const server = newServer();
    server.connections.grants.set("agt_scout", [{ connectionId: "", scope: "tool:web_search" }]);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const cell = await level();
    expect(cell.textContent).toBe("Nothing");
    await chooseOption(app, cell, "Read");
    await act(async () => {});
    expect(server.connections.grants.get("agt_scout")).toEqual([
      { connectionId: "", scope: "tool:web_search" },
      { connectionId: LINEAR, scope: "linear:read" },
    ]);
    await chooseOption(app, await level(), "Read and change");
    await act(async () => {});
    expect(server.connections.grants.get("agt_scout")?.filter((g) => g.connectionId === LINEAR)).toEqual([
      { connectionId: LINEAR, scope: "linear:read" },
      { connectionId: LINEAR, scope: "linear:write" },
    ]);
  });

  test("everything turned off keeps what it gave, spelled out", async () => {
    const server = newServer();
    server.connections.grants.set("agt_scout", [
      { connectionId: "", scope: "*" },
      { connectionId: "", scope: "deny:send_mail" },
    ]);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    expect(all.getAttribute("aria-checked")).toBe("true");
    expect((await level()).hasAttribute("disabled")).toBe(true);
    await app.user.click(all);
    await act(async () => {});
    const after = server.connections.grants.get("agt_scout") ?? [];
    expect(after.some((g) => g.scope === "*")).toBe(false);
    expect(after.filter((g) => g.connectionId === LINEAR).map((g) => g.scope)).toEqual([
      "linear:read",
      "linear:write",
    ]);
    expect(after.some((g) => g.scope === "drive:write")).toBe(true);
    expect(after.some((g) => g.scope === "deny:send_mail")).toBe(true);
    await waitFor(async () => expect((await everything()).getAttribute("aria-checked")).toBe("false"));
    await app.user.click(await everything());
    await act(async () => {});
    expect(server.connections.grants.get("agt_scout")?.some((g) => g.scope === "*")).toBe(true);
  });

  test("turning everything off builds on the access as it is now", async () => {
    const server = newServer();
    server.connections.grants.set("agt_scout", [{ connectionId: "", scope: "*" }]);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    // Someone else denies a tool after this screen loaded.
    server.connections.grants.get("agt_scout")?.push({ connectionId: "", scope: "deny:delete_file" });
    await app.user.click(all);
    await act(async () => {});
    expect(server.connections.grants.get("agt_scout")?.some((g) => g.scope === "deny:delete_file")).toBe(
      true,
    );
  });

  test("everything turned off from a stale screen writes nothing when someone already did it", async () => {
    const server = newServer();
    server.connections.grants.set("agt_scout", [{ connectionId: "", scope: "*" }]);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    expect(all.getAttribute("aria-checked")).toBe("true");
    // Another admin turns it off and leaves Scout reading Team Linear only, after this screen loaded.
    server.connections.grants.set("agt_scout", [{ connectionId: LINEAR, scope: "linear:read" }]);
    await app.user.click(all);
    await act(async () => {});
    expect(server.connections.grants.get("agt_scout")).toEqual([
      { connectionId: LINEAR, scope: "linear:read" },
    ]);
    expect(server.calls.some((call) => call.method === "setAgentScopes")).toBe(false);
    // The group catches up with what is saved.
    await waitFor(async () => expect((await everything()).getAttribute("aria-checked")).toBe("false"));
    expect((await level()).textContent).toBe("Read");
  });

  test("everything turned on from a stale screen writes nothing when someone already did it", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    expect(all.getAttribute("aria-checked")).toBe("false");
    server.connections.grants.set("agt_scout", [{ connectionId: "", scope: "*" }]);
    await app.user.click(all);
    await act(async () => {});
    expect(server.calls.some((call) => call.method === "setAgentAccess")).toBe(false);
    await waitFor(async () => expect((await everything()).getAttribute("aria-checked")).toBe("true"));
  });

  test("a connection removed meanwhile is refused, and the group loads its connections again", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const cell = await level();
    server.agentAccess.shared.length = 0;
    await chooseOption(app, cell, "Read");
    expect(await screen.findByText("That connection is gone: someone removed it meanwhile.")).toBeDefined();
    expect(server.connections.grants.get("agt_scout") ?? []).toEqual([]);
    expect(await screen.findByText("No workspace connections yet")).toBeDefined();
    expect(within(await agentGroup()).queryByRole("combobox") === null).toBe(true);
  });

  test("the Principal Agent archived meanwhile is refused, and its group goes", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    const scout = server.agents.find((agent) => agent.id === "agt_scout");
    if (scout === undefined) throw new Error("no Scout");
    scout.archivedAt = new Date().toISOString();
    await app.user.click(all);
    expect(await screen.findByText("This agent is archived, so its access can't change.")).toBeDefined();
    expect(await screen.findByText("No Principal Agent yet")).toBeDefined();
  });

  test("the switch keeps the focus once the change is saved", async () => {
    const stop = blurOnDisable();
    try {
      await renderApp({ path: PATH, signedInAs: "usr_jonas" }).then(async (app) => {
        const all = await everything();
        await app.user.click(all);
        await waitFor(() => expect(all.getAttribute("aria-checked")).toBe("true"));
        await waitFor(() => expect(document.activeElement === all).toBe(true));
        expect(all.hasAttribute("disabled")).toBe(false);
      });
    } finally {
      stop();
    }
  });

  test("a change someone else saved first is not overwritten: the group loads theirs and says so", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const cell = await level();
    const held = server.hold("setAgentScopes");
    await chooseOption(app, cell, "Read");
    // Between this screen's fresh read and its write, another admin saves Scout's access.
    const theirs = [
      { connectionId: LINEAR, scope: "linear:read" },
      { connectionId: LINEAR, scope: "linear:write" },
    ];
    server.connections.grants.set("agt_scout", theirs);
    held.release();
    expect(
      await screen.findByText(
        "Someone else saved a change here first. You now see what they saved; make your change again.",
      ),
    ).toBeDefined();
    expect(server.connections.grants.get("agt_scout")).toEqual(theirs);
    await waitFor(async () => expect((await level()).textContent).toBe("Read and change"));
  });

  test("while a change is on its way, the group's controls wait and say so", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const cell = await level();
    const held = server.hold("listAgentScopes");
    await chooseOption(app, cell, "Read");
    const group = await agentGroup();
    expect(group.getAttribute("aria-busy")).toBe("true");
    expect(within(group).getByRole("switch", { name: "Everything" }).hasAttribute("disabled")).toBe(true);
    expect(within(group).getByRole("combobox").hasAttribute("disabled")).toBe(true);
    held.release();
    await waitFor(async () => expect((await agentGroup()).getAttribute("aria-busy")).toBe("false"));
    expect(server.connections.grants.get("agt_scout")).toEqual([
      { connectionId: LINEAR, scope: "linear:read" },
    ]);
    expect((await level()).hasAttribute("disabled")).toBe(false);
  });

  test("two quick changes write once", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    const all = await everything();
    await act(async () => {
      fireEvent.click(all);
      fireEvent.click(all);
    });
    await act(async () => {});
    expect(app.server.calls.filter((call) => call.method === "setAgentAccess").length).toBe(1);
  });

  test("without connections the group still offers everything, and leads to Connectors", async () => {
    const server = newServer();
    server.agentAccess.shared.length = 0;
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const group = await agentGroup();
    expect(await within(group).findByText("No workspace connections yet")).toBeDefined();
    expect(within(group).getByRole("switch", { name: "Everything" })).toBeDefined();
    expect(within(group).getAllByRole("link")[0]?.getAttribute("href")).toBe(
      `/workspace/${WS}/settings/connectors`,
    );
  });

  test("a connection whose sign-in hasn't come back is not offered", async () => {
    const server = newServer();
    const linear = server.agentAccess.shared[0];
    if (linear === undefined) throw new Error("no Team Linear");
    linear.pending = true;
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("No workspace connections yet")).toBeDefined();
    expect(within(await agentGroup()).queryByRole("combobox") === null).toBe(true);
  });

  test("the agent's access that fails to load offers a retry", async () => {
    const server = newServer();
    server.force("getAgentAccess", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("The Principal Agent's access could not be loaded")).toBeDefined();
    server.unforce("getAgentAccess");
    await app.user.click(screen.getAllByRole("button", { name: "Retry" })[0] as HTMLElement);
    expect(await everything()).toBeDefined();
  });

  test("a workspace without a Principal Agent says so", async () => {
    const server = newServer();
    server.agents.length = 0;
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("No Principal Agent yet")).toBeDefined();
    expect(screen.queryByRole("switch") === null).toBe(true);
  });

  test("agents that fail to load offer a retry", async () => {
    const server = newServer();
    server.force("listAgents", { kind: "error", status: 500, code: "internal" }, 4);
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    expect(await screen.findByText("The Principal Agent's access could not be loaded")).toBeDefined();
    server.unforce("listAgents");
    await app.user.click(screen.getAllByRole("button", { name: "Retry" })[0] as HTMLElement);
    expect(await everything()).toBeDefined();
  });

  test("an agent that is gone when saving drops its stale access", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const all = await everything();
    server.force("setAgentAccess", { kind: "error", status: 404, code: "not_found" });
    await app.user.click(all);
    expect(await screen.findByText("That no longer exists.")).toBeDefined();
    expect(
      app.server.calls.filter(
        (call) => call.method === "getAgentAccess" && call.params.agentId === "agt_scout",
      ).length,
    ).toBeGreaterThan(1);
  });
});

describe("the sectors' access", () => {
  const withSectors = () => {
    const server = newServer();
    const sectors = new FakeSectors(server);
    return { server, sectors };
  };

  test("each live sector shows what it was granted, with the mode, and leads to its page", async () => {
    const { server } = withSectors();
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const print = await screen.findByRole("group", { name: "Print" });
    expect(await within(print).findByText("Data source")).toBeDefined();
    expect(within(print).getByText("Use")).toBeDefined();
    expect(within(print).getByRole("link").getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_print`);
    const support = screen.getByRole("group", { name: "Support" });
    expect(within(support).getByText("Paused")).toBeDefined();
    const shipping = screen.getByRole("group", { name: "Shipping" });
    expect(await within(shipping).findByText("Nothing granted")).toBeDefined();
    expect(screen.queryByRole("group", { name: "Wholesale" }) === null).toBe(true);
  });

  test("a sector whose grants are refused says who sees them; one that fails offers a retry", async () => {
    const { server } = withSectors();
    server.force(
      "listSectorGrants",
      { kind: "error", status: 403, code: "forbidden" },
      4,
      (p) => p.sectorId === "sec_support",
    );
    await renderApp({ path: PATH, signedInAs: "usr_jonas", server });
    const support = await screen.findByRole("group", { name: "Support" });
    expect(
      await within(support).findByText("Only its members and the workspace's admins see what it may use."),
    ).toBeDefined();
  });

  test("a workspace without sectors says where they get access", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    expect(
      await screen.findByText("No sectors yet. Each sector gets what it may use from its own page."),
    ).toBeDefined();
  });
});

describe("the fake server's access rules, as the server's", () => {
  const statusOf = async (call: () => Promise<unknown>) => {
    try {
      await call();
      return "ok";
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string };
      return `${status} ${code}`;
    }
  };

  test("someone who doesn't manage agents is refused before the agent is looked up", async () => {
    const { runtime } = newTestRuntime({ path: "/", signedInAs: "usr_iris" });
    const { client } = runtime.api;
    expect(
      await statusOf(() =>
        client.call("setAgentScopes", {
          workspaceId: WS,
          agentId: "agt_nobody",
          body: { scopes: [], version: "any" },
        }),
      ),
    ).toBe("403 forbidden");
    expect(
      await statusOf(() =>
        client.call("setAgentAccess", { workspaceId: WS, agentId: "agt_nobody", body: { all: true } }),
      ),
    ).toBe("403 forbidden");
  });

  test("a rule on one tool takes a name of up to 96 characters", async () => {
    const { runtime, server } = newTestRuntime({ path: "/", signedInAs: "usr_jonas" });
    const { client } = runtime.api;
    const rule = (scope: string) => async () => {
      const { version } = await client.call("listAgentScopes", { workspaceId: WS, agentId: "agt_scout" });
      return client.call("setAgentScopes", {
        workspaceId: WS,
        agentId: "agt_scout",
        body: { scopes: [{ connectionId: "", scope }], version },
      });
    };
    expect(await statusOf(rule(`deny:${"a".repeat(96)}`))).toBe("ok");
    expect(await statusOf(rule(`tool:${"a".repeat(97)}`))).toBe("400 access.unknown_scope");
    expect(server.connections.grants.get("agt_scout")).toEqual([
      { connectionId: "", scope: `deny:${"a".repeat(96)}` },
    ]);
  });
});
