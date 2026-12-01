// The MCP access section of the settings, against the fake server: a person makes a token for an outside agent,
// sees it once inside the command to paste, and revokes it. Each token is the person's own.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/mcp`;
const section = () => screen.findByRole("region", { name: "Tokens for outside agents" });

describe("tokens for outside agents", () => {
  test("a member makes a token, sees it once in the command, and revokes it", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    expect(within(part).getByText("You have no tokens yet.")).toBeDefined();
    expect(within(part).getByRole("button", { name: "Create token" }).hasAttribute("disabled")).toBe(true);
    await app.user.type(within(part).getByLabelText("Name"), "Laptop");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    const shown = await within(part).findByText("Copy this now: the token won't show again.");
    const token = server.agentAccess.mcpTokens[0];
    expect(token?.name).toBe("Laptop");
    const command = part.querySelector(".mcp-access__command")?.textContent ?? "";
    expect(command).toContain("claude mcp add --transport http vanr");
    expect(command).toContain("/api/mcp");
    expect(command).toMatch(/Authorization: Bearer vanrmcp_\w+/);
    expect(shown).toBeDefined();

    await app.user.click(within(part).getByRole("button", { name: "I copied it" }));
    expect(part.querySelector(".mcp-access__command") === null).toBe(true);
    const list = within(part).getByRole("list", { name: "Your tokens" });
    expect(list.textContent).toContain("Laptop");
    expect(list.textContent).toContain("never used");
    expect(list.textContent).not.toContain("vanrmcp_");

    await app.user.click(within(list).getByRole("button", { name: "Revoke Laptop" }));
    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
    expect(await within(part).findByText("You have no tokens yet.")).toBeDefined();
  });

  test("another person's tokens don't show", async () => {
    const server = newServer();
    server.agentAccess.mcpTokens.push({
      id: "mcpt_ana",
      workspaceId: WS,
      userId: "usr_ana",
      name: "Ana's laptop",
      hint: "abcd",
      createdAt: "2026-11-01T09:00:00.000Z",
      expiresAt: "2027-01-30T09:00:00.000Z",
      lastUsedAt: null,
    });
    await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    expect(await within(part).findByText("You have no tokens yet.")).toBeDefined();
    expect(part.textContent).not.toContain("Ana's laptop");
  });
});
