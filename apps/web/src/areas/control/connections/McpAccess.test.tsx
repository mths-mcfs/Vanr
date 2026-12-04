// The MCP access section of the settings, against the fake server: a person makes a token for an outside agent,
// picks read-only scopes (chat, wiki and issues by default; bases, drive, memories and calendar opt-in), sees
// the token once inside the command to paste, and revokes it. Each token is the person's own.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/mcp`;
const section = () => screen.findByRole("region", { name: "Tokens for outside agents" });

describe("tokens for outside agents", () => {
  test("a member makes a token with default scopes, sees it once in the command, and revokes it", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    expect(within(part).getByText("You have no tokens yet.")).toBeDefined();
    expect(within(part).getByRole("button", { name: "Create token" }).hasAttribute("disabled")).toBe(true);

    // Default triad checked; opt-in domains unchecked.
    for (const label of ["Chat", "Wiki", "Issues"]) {
      expect(within(part).getByRole("checkbox", { name: label }).getAttribute("aria-checked")).toBe("true");
    }
    for (const label of ["Bases", "Drive", "Memories", "Calendar"]) {
      expect(within(part).getByRole("checkbox", { name: label }).getAttribute("aria-checked")).toBe("false");
    }

    await app.user.type(within(part).getByLabelText("Name"), "Laptop");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    const shown = await within(part).findByText("Copy this now: the token won't show again.");
    const token = server.agentAccess.mcpTokens[0];
    expect(token?.name).toBe("Laptop");
    expect(token?.scopes).toEqual(["chat", "wiki", "issues"]);
    const command = part.querySelector(".mcp-access__command")?.textContent ?? "";
    expect(command).toContain("claude mcp add --transport http vanr");
    expect(command).toContain("/api/mcp");
    expect(command).toMatch(/Authorization: Bearer vanrmcp_\w+/);
    expect(shown).toBeDefined();

    await app.user.click(within(part).getByRole("button", { name: "I copied it" }));
    expect(part.querySelector(".mcp-access__command") === null).toBe(true);
    const list = within(part).getByRole("list", { name: "Your tokens" });
    expect(list.textContent).toContain("Laptop");
    expect(list.textContent).toContain("Chat");
    expect(list.textContent).toContain("Wiki");
    expect(list.textContent).toContain("Issues");
    expect(list.textContent).not.toContain("Bases");
    expect(list.textContent).toContain("never used");
    expect(list.textContent).not.toContain("vanrmcp_");

    await app.user.click(within(list).getByRole("button", { name: "Revoke Laptop" }));
    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
    expect(await within(part).findByText("You have no tokens yet.")).toBeDefined();
  });

  test("a member selects custom opt-in scopes, sees them on the token, and selection resets to defaults", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Ops assistant");
    await app.user.click(within(part).getByRole("checkbox", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Bases" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Calendar" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await within(part).findByText("Copy this now: the token won't show again.");

    const token = server.agentAccess.mcpTokens[0];
    expect(token?.scopes).toEqual(["chat", "issues", "bases", "calendar"]);

    // Selection resets to defaults after creation.
    expect(within(part).getByRole("checkbox", { name: "Wiki" }).getAttribute("aria-checked")).toBe("true");
    expect(within(part).getByRole("checkbox", { name: "Bases" }).getAttribute("aria-checked")).toBe("false");
    expect(within(part).getByRole("checkbox", { name: "Calendar" }).getAttribute("aria-checked")).toBe(
      "false",
    );

    const list = within(part).getByRole("list", { name: "Your tokens" });
    expect(list.textContent).toContain("Bases");
    expect(list.textContent).toContain("Calendar");
    expect(list.textContent).not.toContain("Wiki");
  });

  test("unchecking every scope disables creating a token until one is picked again", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Empty");
    const submit = within(part).getByRole("button", { name: "Create token" });
    expect(submit.hasAttribute("disabled")).toBe(false);

    await app.user.click(within(part).getByRole("checkbox", { name: "Chat" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Issues" }));
    expect(submit.hasAttribute("disabled")).toBe(true);

    await app.user.click(within(part).getByRole("checkbox", { name: "Drive" }));
    expect(submit.hasAttribute("disabled")).toBe(false);
    await app.user.click(submit);
    await within(part).findByText("Copy this now: the token won't show again.");
    expect(server.agentAccess.mcpTokens[0]?.scopes).toEqual(["drive"]);
  });

  test("another person's tokens don't show", async () => {
    const server = newServer();
    server.agentAccess.mcpTokens.push({
      id: "mcpt_ana",
      workspaceId: WS,
      userId: "usr_ana",
      name: "Ana's laptop",
      hint: "abcd",
      scopes: ["chat", "wiki", "issues"],
      createdAt: "2026-11-01T09:00:00.000Z",
      expiresAt: "2027-01-30T09:00:00.000Z",
      lastUsedAt: null,
    });
    await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    expect(await within(part).findByText("You have no tokens yet.")).toBeDefined();
    expect(part.textContent).not.toContain("Ana's laptop");
  });

  test("legacy tokens without scopes decode to default scopes and keep revoke controls intact", async () => {
    const server = newServer();
    server.agentAccess.mcpTokens.push({
      id: "mcpt_legacy",
      workspaceId: WS,
      userId: "usr_iris",
      name: "Legacy laptop",
      hint: "9999",
      scopes: undefined as unknown as ["chat"],
      createdAt: "2026-11-01T09:00:00.000Z",
      expiresAt: "2027-01-30T09:00:00.000Z",
      lastUsedAt: null,
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    const list = await within(part).findByRole("list", { name: "Your tokens" });
    expect(list.textContent).toContain("Legacy laptop");
    expect(list.textContent).toContain("Chat");
    expect(list.textContent).toContain("Wiki");
    expect(list.textContent).toContain("Issues");
    const revoke = within(list).getByRole("button", { name: "Revoke Legacy laptop" });
    await app.user.click(revoke);
    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
  });

  test("withholds the copy command and offers direct revoke when the server grants different scopes than requested", async () => {
    const server = newServer();
    server.agentAccess.legacyMcpTokens = true;
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Bases only");
    await app.user.click(within(part).getByRole("checkbox", { name: "Chat" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Issues" }));
    await app.user.click(within(part).getByRole("checkbox", { name: "Bases" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));

    const title = await within(part).findByText("Token created with different access than requested");
    const callout = title.closest(".vr-callout") as HTMLElement;
    expect(callout).not.toBeNull();
    expect(callout.textContent).toContain("Chat, Wiki, Issues");
    expect(part.querySelector(".mcp-access__command")).toBeNull();
    expect(part.textContent).not.toContain("claude mcp add");
    expect(part.textContent).not.toContain("vanrmcp_");

    await app.user.click(within(callout).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
    expect(within(part).queryByText("Token created with different access than requested")).toBeNull();
  });
});
