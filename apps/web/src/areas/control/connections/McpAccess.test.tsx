// The MCP access section of the settings, against the fake server: a person makes a token for an outside agent,
// picks read-only scopes (chat, wiki and issues by default; bases, drive, memories and calendar opt-in), sees
// the token once inside the command to paste, and revokes it. Each token is the person's own.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type App, newServer, renderApp } from "../../../../test/app.tsx";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/mcp`;
/** The section: its form names it, and the copy-once group and the tokens follow it. */
const section = async () => {
  await screen.findByRole("form", { name: "Tokens for outside agents" });
  return document.body;
};
/** The command shown once with a new token, or "" when none shows. */
const command = () => screen.queryByText(/claude mcp add/)?.textContent ?? "";
const MISMATCH = "Token created with different access than requested";
const mutationCacheText = (app: App) =>
  JSON.stringify(
    app.runtime.queryClient
      .getMutationCache()
      .getAll()
      .map((each) => each.state),
  );

describe("tokens for outside agents", () => {
  test("a member makes a token with default scopes, sees it once in the command, and revokes it", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    expect(within(part).queryByRole("list", { name: "Your tokens" }) === null).toBe(true);
    expect(within(part).getByRole("button", { name: "Create token" }).hasAttribute("disabled")).toBe(true);

    // Default triad checked; opt-in domains unchecked.
    for (const label of ["Chat", "Wiki", "Issues"]) {
      expect(within(part).getByRole("switch", { name: label }).getAttribute("aria-checked")).toBe("true");
    }
    for (const label of ["Bases", "Drive", "Memories", "Calendar"]) {
      expect(within(part).getByRole("switch", { name: label }).getAttribute("aria-checked")).toBe("false");
    }

    await app.user.type(within(part).getByLabelText("Name"), "Laptop");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    const shown = await within(part).findByText("Copy this now: the token won't show again.");
    const token = server.agentAccess.mcpTokens[0];
    expect(token?.name).toBe("Laptop");
    expect(token?.scopes).toEqual(["chat", "wiki", "issues"]);
    const shownCommand = command();
    expect(shownCommand).toContain("claude mcp add --transport http vanr");
    expect(shownCommand).toContain("/api/mcp");
    expect(shownCommand).toMatch(/Authorization: Bearer vanrmcp_\w+/);
    expect(shown).toBeDefined();
    // Even while the one-time command is visible, the raw bearer never enters TanStack's MutationCache.
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");

    await app.user.click(within(part).getByRole("button", { name: "I copied it" }));
    expect(command()).toBe("");
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");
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
    await waitFor(() =>
      expect(within(part).queryByRole("list", { name: "Your tokens" }) === null).toBe(true),
    );
  });

  test("a member selects custom opt-in scopes, sees them on the token, and selection resets to defaults", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Ops assistant");
    await app.user.click(within(part).getByRole("switch", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("switch", { name: "Bases" }));
    await app.user.click(within(part).getByRole("switch", { name: "Calendar" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await within(part).findByText("Copy this now: the token won't show again.");

    const token = server.agentAccess.mcpTokens[0];
    expect(token?.scopes).toEqual(["chat", "issues", "bases", "calendar"]);

    // Selection resets to defaults after creation.
    expect(within(part).getByRole("switch", { name: "Wiki" }).getAttribute("aria-checked")).toBe("true");
    expect(within(part).getByRole("switch", { name: "Bases" }).getAttribute("aria-checked")).toBe("false");
    expect(within(part).getByRole("switch", { name: "Calendar" }).getAttribute("aria-checked")).toBe("false");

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

    await app.user.click(within(part).getByRole("switch", { name: "Chat" }));
    await app.user.click(within(part).getByRole("switch", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("switch", { name: "Issues" }));
    expect(submit.hasAttribute("disabled")).toBe(true);

    await app.user.click(within(part).getByRole("switch", { name: "Drive" }));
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
    // Once the list has loaded, it shows nothing: Ana's token is hers.
    await waitFor(() => expect(within(part).queryByText("Loading") === null).toBe(true));
    expect(within(part).queryByRole("list", { name: "Your tokens" }) === null).toBe(true);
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

  test("withholds the copy command, keeps the bearer out of the mutation cache, and offers dismiss or direct revoke on scope mismatch", async () => {
    const server = newServer();
    server.agentAccess.legacyMcpTokens = true;
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Bases only");
    await app.user.click(within(part).getByRole("switch", { name: "Chat" }));
    await app.user.click(within(part).getByRole("switch", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("switch", { name: "Issues" }));
    await app.user.click(within(part).getByRole("switch", { name: "Bases" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));

    await within(part).findByText(MISMATCH);
    const callout = screen.getByRole("group", { name: MISMATCH });
    expect(callout !== null).toBe(true);
    expect(callout.textContent).toContain("Chat, Wiki, Issues");
    expect(command()).toBe("");
    expect(part.textContent).not.toContain("claude mcp add");
    expect(part.textContent).not.toContain("vanrmcp_");
    // The raw bearer never enters TanStack's MutationCache while the warning is visible.
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");

    await app.user.click(within(callout).getByRole("button", { name: "Dismiss" }));
    expect(within(part).queryByText("Token created with different access than requested") === null).toBe(
      true,
    );
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");

    // Creating another mismatched token still keeps the bearer out of the cache and supports direct revoke.
    await app.user.type(within(part).getByLabelText("Name"), "Drive only");
    await app.user.click(within(part).getByRole("switch", { name: "Chat" }));
    await app.user.click(within(part).getByRole("switch", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("switch", { name: "Issues" }));
    await app.user.click(within(part).getByRole("switch", { name: "Drive" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));

    await within(part).findByText(MISMATCH);
    const secondCallout = screen.getByRole("group", { name: MISMATCH });
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");
    await app.user.click(within(secondCallout).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(1));
    expect(within(part).queryByText("Token created with different access than requested") === null).toBe(
      true,
    );
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");
  });

  test("two synchronous Revoke clicks send one delete and close the mismatch warning without an error", async () => {
    const server = newServer();
    server.agentAccess.legacyMcpTokens = true;
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Bases only");
    await app.user.click(within(part).getByRole("switch", { name: "Chat" }));
    await app.user.click(within(part).getByRole("switch", { name: "Wiki" }));
    await app.user.click(within(part).getByRole("switch", { name: "Issues" }));
    await app.user.click(within(part).getByRole("switch", { name: "Bases" }));
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));

    await within(part).findByText(MISMATCH);
    const callout = screen.getByRole("group", { name: MISMATCH });
    const calloutRevoke = within(callout).getByRole("button", { name: "Revoke" });

    await act(async () => {
      fireEvent.click(calloutRevoke);
      fireEvent.click(calloutRevoke);
    });

    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
    expect(app.server.calls.filter((call) => call.method === "revokeMcpToken")).toHaveLength(1);
    expect(within(part).queryByText("Token created with different access than requested") === null).toBe(
      true,
    );
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(document.querySelector('.vr-toast[data-tone="danger"]') === null).toBe(true);

    // Same synchronous latch protects the token list's Revoke button.
    server.agentAccess.legacyMcpTokens = false;
    await app.user.type(within(part).getByLabelText("Name"), "Laptop");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await within(part).findByText("Copy this now: the token won't show again.");
    await app.user.click(within(part).getByRole("button", { name: "I copied it" }));

    const list = within(part).getByRole("list", { name: "Your tokens" });
    const rowRevoke = within(list).getByRole("button", { name: "Revoke Laptop" });
    await act(async () => {
      fireEvent.click(rowRevoke);
      fireEvent.click(rowRevoke);
    });

    await waitFor(() => expect(server.agentAccess.mcpTokens).toHaveLength(0));
    expect(app.server.calls.filter((call) => call.method === "revokeMcpToken")).toHaveLength(2);
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(document.querySelector('.vr-toast[data-tone="danger"]') === null).toBe(true);
  });

  test("revoking token A while creating token B finishes never discards B's one-time copy command", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Token A");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await within(part).findByText("Copy this now: the token won't show again.");
    const commandA = command();
    expect(commandA).toMatch(/Authorization: Bearer vanrmcp_\w+/);

    const heldRevoke = server.hold("revokeMcpToken");
    const heldCreate = server.hold("createMcpToken");

    const list = within(part).getByRole("list", { name: "Your tokens" });
    await app.user.click(within(list).getByRole("button", { name: "Revoke Token A" }));
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "revokeMcpToken")).toHaveLength(1),
    );

    const nameInput = within(part).getByLabelText("Name");
    await app.user.type(nameInput, "Token B");
    const form = nameInput.closest("form") as HTMLFormElement;

    // Submit Create B and resolve Revoke A before React flushes Create B's pending state.
    await act(async () => {
      fireEvent.submit(form);
      heldRevoke.release();
    });
    await waitFor(() => expect(command()).toBe(""));

    await act(async () => {
      heldCreate.release();
    });

    await within(part).findByText("Copy this now: the token won't show again.");
    const commandB = command();
    expect(commandB).toMatch(/Authorization: Bearer vanrmcp_\w+/);
    expect(commandB).not.toBe(commandA);
    await waitFor(() => {
      const updatedList = within(part).getByRole("list", { name: "Your tokens" });
      expect(updatedList.textContent).toContain("Token B");
      expect(updatedList.textContent).not.toContain("Token A");
    });
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");
  });

  test("a failed second create preserves the existing uncopied token banner and keeps the form editable", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    await app.user.type(within(part).getByLabelText("Name"), "Token A");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await within(part).findByText("Copy this now: the token won't show again.");
    const commandA = command();
    expect(commandA).toMatch(/Authorization: Bearer vanrmcp_\w+/);

    server.force("createMcpToken", { kind: "error", status: 409, code: "conflict" });
    const nameInput = within(part).getByLabelText("Name") as HTMLInputElement;
    await app.user.type(nameInput, "Token B");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));

    await waitFor(() => expect(document.querySelector('.vr-toast[data-tone="danger"]') !== null).toBe(true));
    expect(within(part).getByText("Copy this now: the token won't show again.")).toBeDefined();
    expect(command()).toBe(commandA);
    expect(nameInput.value).toBe("Token B");
    expect(mutationCacheText(app)).not.toContain("vanrmcp_");
  });

  test("a failed create that settles after navigating to General shows no danger toast", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();

    server.force("createMcpToken", {
      kind: "error",
      status: 409,
      code: "mcp.too_many_tokens",
      message: "At most 10 tokens",
    });
    const heldCreate = server.hold("createMcpToken");
    await app.user.type(within(part).getByLabelText("Name"), "Late 409");
    await app.user.click(within(part).getByRole("button", { name: "Create token" }));
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "createMcpToken")).toHaveLength(1),
    );

    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/settings/general` }));
    await screen.findByRole("heading", { level: 2, name: "General" });
    expect(screen.queryByRole("form", { name: "Tokens for outside agents" }) === null).toBe(true);

    await act(async () => {
      heldCreate.release();
    });
    await waitFor(() =>
      expect(
        app.runtime.queryClient
          .getMutationCache()
          .getAll()
          .some((each) => each.state.status === "pending"),
      ).toBe(false),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('.vr-toast[data-tone="danger"]') === null).toBe(true);
    expect(document.body.textContent).not.toContain("At most 10 tokens");
  });

  test("a failed revoke that settles after navigating to General shows no danger toast", async () => {
    const server = newServer();
    server.agentAccess.mcpTokens.push({
      id: "mcpt_unmount",
      workspaceId: WS,
      userId: "usr_iris",
      name: "Existing",
      hint: "1234",
      scopes: ["chat", "wiki", "issues"],
      createdAt: "2026-11-01T09:00:00.000Z",
      expiresAt: "2027-01-30T09:00:00.000Z",
      lastUsedAt: null,
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_iris", server });
    const part = await section();
    const list = await within(part).findByRole("list", { name: "Your tokens" });

    server.force("revokeMcpToken", { kind: "error", status: 500, code: "internal" });
    const heldRevoke = server.hold("revokeMcpToken");
    await app.user.click(within(list).getByRole("button", { name: "Revoke Existing" }));
    await waitFor(() =>
      expect(app.server.calls.filter((call) => call.method === "revokeMcpToken")).toHaveLength(1),
    );

    await act(() => app.runtime.router.navigate({ to: `/workspace/${WS}/settings/general` }));
    await screen.findByRole("heading", { level: 2, name: "General" });
    expect(screen.queryByRole("form", { name: "Tokens for outside agents" }) === null).toBe(true);

    await act(async () => {
      heldRevoke.release();
    });
    await waitFor(() =>
      expect(
        app.runtime.queryClient
          .getMutationCache()
          .getAll()
          .some((each) => each.state.status === "pending"),
      ).toBe(false),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('.vr-toast[data-tone="danger"]') === null).toBe(true);
  });
});
