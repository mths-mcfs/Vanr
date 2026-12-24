import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const WORKSPACE = "workspace_birchwood";
const PROVIDERS = `/workspace/${WORKSPACE}/settings/providers`;
const SCOUT_MODEL = `/workspace/${WORKSPACE}/agents/agt_scout?view=model`;

describe("workspace AI providers settings", () => {
  test("an admin registers a native provider and a custom Ollama provider without a key", async () => {
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_jonas" });
    expect(await screen.findByText("No providers configured")).toBeDefined();

    // Register a native provider (DeepSeek).
    await app.user.click(screen.getByRole("button", { name: "Add provider" }));
    let dialog = await screen.findByRole("dialog", { name: "Add provider" });
    await chooseOption(app, within(dialog).getByRole("combobox", { name: /Provider/ }), "DeepSeek");
    await app.user.type(within(dialog).getByLabelText(/Label/), "DeepSeek Prod");
    await app.user.type(within(dialog).getByLabelText(/API key/), "sk-deepseek-1234567890");
    await app.user.click(within(dialog).getByRole("button", { name: "Add provider" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const activeList = await screen.findByRole("list", { name: "Active credentials" });
    expect(activeList.textContent).toContain("DeepSeek Prod");
    expect(activeList.textContent).toContain("DeepSeek");
    expect(activeList.textContent).toContain("sk-d…7890");

    // Register a custom OpenAI-compatible provider (Ollama, no API key, llama3.2 with 8192 context).
    // Typing a native key first and switching to custom must clear apiKey so no secret leaks into the request.
    await app.user.click(screen.getByRole("button", { name: "Add provider" }));
    dialog = await screen.findByRole("dialog", { name: "Add provider" });
    await app.user.type(within(dialog).getByLabelText(/API key/), "sk-native-secret-123456");
    await chooseOption(
      app,
      within(dialog).getByRole("combobox", { name: /Provider/ }),
      "Custom OpenAI-compatible",
    );
    expect((within(dialog).getByLabelText(/API key/) as HTMLInputElement).value).toBe("");
    await app.user.type(within(dialog).getByLabelText("Label"), "Local Ollama");
    await app.user.type(within(dialog).getByLabelText(/Base URL/), "http://localhost:11434/v1");
    await app.user.type(within(dialog).getByLabelText(/Model ID/), "llama3.2");
    await app.user.type(within(dialog).getByLabelText("Context window (optional)"), "8192");
    await app.user.click(within(dialog).getByRole("button", { name: "Add provider" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const createCustomParams = app.server.calls
      .filter((call) => call.method === "createCredential")
      .at(-1)?.params;
    expect(createCustomParams?.apiKey).toBeUndefined();
    const items = within(await screen.findByRole("list", { name: "Active credentials" })).getAllByRole(
      "listitem",
    );
    expect(items).toHaveLength(2);
    const ollamaItem = items.find((item) => item.textContent?.includes("Local Ollama"));
    expect(ollamaItem?.textContent).toContain("Custom OpenAI-compatible");
    expect(ollamaItem?.textContent).toContain("No key");
    expect(ollamaItem?.textContent).toContain("http://localhost:11434/v1");
    expect(ollamaItem?.textContent).toContain("1 model");

    const stored = app.server.agentWork.credentials.find((cred) => cred.label === "Local Ollama");
    expect(stored).toMatchObject({
      provider: "custom",
      keyPreview: "none",
      baseUrl: "http://localhost:11434/v1",
      customModels: [{ id: "llama3.2", contextWindow: 8192 }],
    });
  });

  test("setting and clearing the primary credential persists when rereading getSettings", async () => {
    const server = newServer();
    server.agentWork.credentials.push({
      id: "cred_xai",
      workspaceId: WORKSPACE,
      label: "xAI Main",
      provider: "xai",
      keyPreview: "xai-…9999",
      createdAt: "2026-11-02T09:00:00.000Z",
      revokedAt: null,
    });
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_jonas", server });
    const list = await screen.findByRole("list", { name: "Active credentials" });
    await app.user.click(within(list).getByRole("button", { name: "Set as primary" }));

    expect(await screen.findByText("xAI Main is now the primary workspace credential")).toBeDefined();
    expect(within(list).getByText("Primary")).toBeDefined();
    expect(within(list).getByRole("button", { name: "Clear primary" })).toBeDefined();

    const reread = await app.runtime.api.client.api.getSettings({ workspaceId: WORKSPACE });
    expect(reread.primaryCredentialId).toBe("cred_xai");

    await app.user.click(within(list).getByRole("button", { name: "Clear primary" }));
    expect(await screen.findByText("Primary workspace credential cleared")).toBeDefined();
    const afterClear = await app.runtime.api.client.api.getSettings({ workspaceId: WORKSPACE });
    expect(afterClear.primaryCredentialId).toBeNull();
  });

  test("an admin rotates a key, revokes a credential, and permanently removes it", async () => {
    const server = newServer();
    server.agentWork.credentials.push({
      id: "cred_deepseek",
      workspaceId: WORKSPACE,
      label: "DeepSeek Key",
      provider: "deepseek",
      keyPreview: "sk-o…1111",
      createdAt: "2026-11-02T09:00:00.000Z",
      revokedAt: null,
    });
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_jonas", server });
    const active = await screen.findByRole("list", { name: "Active credentials" });

    // Rotate key.
    await app.user.click(within(active).getByRole("button", { name: "Rotate key" }));
    const rotateDialog = await screen.findByRole("dialog", { name: "Rotate key for DeepSeek Key" });
    await app.user.type(within(rotateDialog).getByLabelText(/API key/), "sk-newkey-9876543210");
    await app.user.click(within(rotateDialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(await within(active).findByText("sk-n…3210")).toBeDefined();

    // Revoke (purge: false).
    await app.user.click(within(active).getByRole("button", { name: "Revoke" }));
    const revokeConfirm = await screen.findByRole("alertdialog", { name: "Revoke DeepSeek Key?" });
    await app.user.click(within(revokeConfirm).getByRole("button", { name: "Revoke credential" }));
    const revokedList = await screen.findByRole("list", { name: "Revoked credentials" });
    expect(revokedList.textContent).toContain("DeepSeek Key");
    expect(revokedList.textContent).toContain("Revoked");
    expect(server.agentWork.credentials[0]?.revokedAt).not.toBeNull();

    // Permanently remove (purge: true).
    await app.user.click(within(revokedList).getByRole("button", { name: "Remove" }));
    const purgeConfirm = await screen.findByRole("alertdialog", {
      name: "Remove DeepSeek Key permanently?",
    });
    await app.user.click(within(purgeConfirm).getByRole("button", { name: "Remove permanently" }));
    expect(await screen.findByText("No providers configured")).toBeDefined();
    expect(server.agentWork.credentials).toHaveLength(0);
  });

  test("an admin updates a custom provider's base URL and adds a second custom model", async () => {
    const server = newServer();
    server.agentWork.credentials.push({
      id: "cred_ollama",
      workspaceId: WORKSPACE,
      label: "Local Ollama",
      provider: "custom",
      keyPreview: "none",
      baseUrl: "http://localhost:11434/v1",
      customModels: [{ id: "llama3.2", contextWindow: 8192 }],
      createdAt: "2026-11-02T09:00:00.000Z",
      revokedAt: null,
    });
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_jonas", server });
    const active = await screen.findByRole("list", { name: "Active credentials" });
    await app.user.click(within(active).getByRole("button", { name: "Update configuration" }));
    const dialog = await screen.findByRole("dialog", { name: "Update Local Ollama" });
    const urlInput = within(dialog).getByLabelText(/Base URL/);
    await app.user.clear(urlInput);
    await app.user.type(urlInput, "http://127.0.0.1:1234/v1");
    await app.user.click(within(dialog).getByRole("button", { name: "Add model" }));
    const idInputs = within(dialog).getAllByLabelText(/Model ID/);
    await app.user.type(idInputs[1] as HTMLElement, "qwen2.5");
    await app.user.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(active.textContent).toContain("http://127.0.0.1:1234/v1");
    expect(active.textContent).toContain("2 models");
    expect(server.agentWork.credentials[0]?.customModels?.map((m) => m.id)).toEqual(["llama3.2", "qwen2.5"]);
  });

  test("an admin toggles vision, reasoning, and utility flags and sees validation errors on blur", async () => {
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_jonas" });
    await app.user.click(await screen.findByRole("button", { name: "Add provider" }));
    const dialog = await screen.findByRole("dialog", { name: "Add provider" });
    await chooseOption(
      app,
      within(dialog).getByRole("combobox", { name: /Provider/ }),
      "Custom OpenAI-compatible",
    );
    await app.user.type(within(dialog).getByLabelText("Label"), "Vision Gateway");
    const urlInput = within(dialog).getByLabelText(/Base URL/);
    await app.user.click(urlInput);
    await app.user.tab();
    expect(await within(dialog).findByText("Enter a valid http:// or https:// URL.")).toBeDefined();
    await app.user.type(urlInput, "http://localhost:11434/v1");

    const modelRows = within(dialog).getAllByRole("listitem");
    const firstRow = modelRows[0] as HTMLElement;
    const contextInput = within(firstRow).getByLabelText("Context window (optional)");
    await app.user.type(within(firstRow).getByLabelText(/Model ID/), "llava");
    await app.user.type(contextInput, "512");
    await app.user.tab();
    expect(
      await within(dialog).findByText("Context window must be a whole number from 1,024 to 2,000,000."),
    ).toBeDefined();
    await app.user.clear(contextInput);
    await app.user.type(contextInput, "8192");

    await app.user.click(within(firstRow).getByRole("checkbox", { name: "Vision" }));
    await app.user.click(within(firstRow).getByRole("checkbox", { name: "Reasoning" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Add model" }));

    const secondRow = within(dialog).getAllByRole("listitem")[1] as HTMLElement;
    await app.user.type(within(secondRow).getByLabelText(/Model ID/), "tiny-util");
    await app.user.click(within(secondRow).getByRole("checkbox", { name: "Utility" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Add provider" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const stored = app.server.agentWork.credentials.find((cred) => cred.label === "Vision Gateway");
    expect(stored?.customModels).toEqual([
      { id: "llava", contextWindow: 8192, vision: true, reasoning: true },
      { id: "tiny-util", utility: true },
    ]);

    const active = await screen.findByRole("list", { name: "Active credentials" });
    await app.user.click(within(active).getByRole("button", { name: "Update configuration" }));
    const editDialog = await screen.findByRole("dialog", { name: "Update Vision Gateway" });
    const editRows = within(editDialog).getAllByRole("listitem");
    expect(
      within(editRows[0] as HTMLElement)
        .getByRole("checkbox", { name: "Vision" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(editRows[1] as HTMLElement)
        .getByRole("checkbox", { name: "Utility" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await app.user.click(within(editRows[0] as HTMLElement).getByRole("checkbox", { name: "Vision" }));
    await app.user.click(within(editDialog).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(app.server.agentWork.credentials[0]?.customModels).toEqual([
      { id: "llava", contextWindow: 8192, reasoning: true },
      { id: "tiny-util", utility: true },
    ]);
  });

  test("a member without manage_credentials sees the locked state and never calls listCredentials", async () => {
    const app = await renderApp({ path: PROVIDERS, signedInAs: "usr_iris" });
    expect(await screen.findByText("This section is for admins")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull();
    expect(app.server.calls.some((call) => call.method === "listCredentials")).toBe(false);
  });
});

describe("agent credential and model switching in Model.tsx", () => {
  test("switching between two active credentials updates credentialId and model together via updateAgent", async () => {
    const server = newServer();
    server.agentWork.credentials.push(
      {
        id: "cred_anthropic",
        workspaceId: WORKSPACE,
        label: "Anthropic Main",
        provider: "anthropic",
        keyPreview: "sk-a…1111",
        createdAt: "2026-11-02T09:00:00.000Z",
        revokedAt: null,
      },
      {
        id: "cred_ollama",
        workspaceId: WORKSPACE,
        label: "Local Ollama",
        provider: "custom",
        keyPreview: "none",
        baseUrl: "http://localhost:11434/v1",
        customModels: [
          { id: "llama3.2", label: "Llama 3.2", contextWindow: 8192 },
          { id: "qwen2.5", label: "Qwen 2.5", contextWindow: 32768 },
        ],
        createdAt: "2026-11-02T09:01:00.000Z",
        revokedAt: null,
      },
    );
    const app = await renderApp({ path: SCOUT_MODEL, signedInAs: "usr_jonas", server });

    const credSelect = await screen.findByRole("combobox", { name: "Credential" });
    expect(credSelect.textContent).toBe("Workspace default");

    // Switch to custom Ollama credential: fetches models for cred_ollama and saves credentialId + model together.
    await chooseOption(app, credSelect, "Local Ollama (Custom OpenAI-compatible)");
    expect(await screen.findByText("Model saved")).toBeDefined();

    const patchCall = server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params;
    expect(patchCall).toMatchObject({
      agentId: "agt_scout",
      credentialId: "cred_ollama",
      model: "llama3.2",
    });

    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" }).textContent).toBe("Llama 3.2"),
    );

    // Switch to Anthropic credential: picks an Anthropic model in the same updateAgent call.
    await chooseOption(
      app,
      screen.getByRole("combobox", { name: "Credential" }),
      "Anthropic Main (Anthropic)",
    );
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "updateAgent").at(-1)?.params).toMatchObject({
        agentId: "agt_scout",
        credentialId: "cred_anthropic",
        model: "claude-haiku-5-5",
      }),
    );
  });

  test("a member without manage_credentials sees no credential picker and never calls listCredentials", async () => {
    const app = await renderApp({ path: SCOUT_MODEL, signedInAs: "usr_iris" });
    expect(await screen.findByText("Only admins change the model.")).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Credential" })).toBeNull();
    expect(app.server.calls.some((call) => call.method === "listCredentials")).toBe(false);
  });
});
