// External channels section of Settings -> Connectors (Chatwoot, UAZAPI, Z-API) against the fake server.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { chooseOption, renderApp } from "../../../../test/app.tsx";

const WS = "workspace_birchwood";
const PATH = `/workspace/${WS}/settings/connectors`;

describe("external channels settings", () => {
  test("an admin creates a bridge with auto-reply off by default, sees the one-time secret, and never caches the API token", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_jonas" });
    const section = await screen.findByRole("region", { name: "External channels" });
    expect(within(section).getByText("No external channel bridges")).toBeDefined();

    await app.user.click(within(section).getByRole("button", { name: "Add bridge" }));
    const dialog = await screen.findByRole("dialog", { name: "Add external channel bridge" });

    // Auto-reply switch is OFF by default.
    const autoReply = within(dialog).getByRole("switch", { name: "Enable outbound auto-reply" });
    expect(autoReply.getAttribute("aria-checked")).toBe("false");

    await chooseOption(app, within(dialog).getByLabelText("Provider"), "UAZAPI");
    await app.user.type(within(dialog).getByLabelText("Name"), "Support WhatsApp");
    await app.user.type(within(dialog).getByLabelText("API base URL"), "https://uaz.example");
    await app.user.type(within(dialog).getByLabelText("API token"), "test-uaz-token-placeholder");
    await app.user.type(within(dialog).getByLabelText("Sender allowlist"), "+5511999991111");

    await app.user.click(within(dialog).getByRole("button", { name: "Create bridge" }));
    expect(await screen.findByText("Support WhatsApp is connected.")).toBeDefined();
    expect(screen.queryByRole("dialog") === null).toBe(true);

    // One-time tokenized callback URL banner is shown for UAZAPI and row displays Inbound only + Active.
    expect(within(section).getByText("Copy the webhook secret for Support WhatsApp")).toBeDefined();
    expect(
      within(section).getByText(/\/api\/v1\/hooks\/external-channels\/ecb_1\/test-bridge-webhook-secret-1/),
    ).toBeDefined();
    expect(within(section).getByRole("button", { name: "Copy tokenized webhook URL" })).toBeDefined();
    const list = within(section).getByRole("list", { name: "External channel bridges" });
    expect(within(list).getByText("Support WhatsApp")).toBeDefined();
    expect(within(list).getByText("Active")).toBeDefined();
    expect(within(list).getByText("Inbound only")).toBeDefined();

    // API token never lingers in query/mutation caches or web storage.
    const cached = JSON.stringify([
      app.runtime.queryClient
        .getMutationCache()
        .getAll()
        .map((each) => each.state.variables),
      app.runtime.queryClient
        .getQueryCache()
        .getAll()
        .map((each) => each.state.data),
    ]);
    expect(cached.includes("test-uaz-token-placeholder")).toBe(false);
    expect(
      JSON.stringify({ ...localStorage, ...sessionStorage }).includes("test-uaz-token-placeholder"),
    ).toBe(false);
  });

  test("an admin tests, pauses, resumes, rotates secret, edits auto-reply, and revokes a bridge", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    const section = await screen.findByRole("region", { name: "External channels" });

    await app.user.click(within(section).getByRole("button", { name: "Add bridge" }));
    const dialog = await screen.findByRole("dialog", { name: "Add external channel bridge" });
    await app.user.type(within(dialog).getByLabelText("Name"), "Chatwoot Desk");
    await app.user.type(within(dialog).getByLabelText("API base URL"), "https://cw.example");
    await app.user.type(within(dialog).getByLabelText("API token"), "test-cw-token-placeholder");
    await app.user.click(within(dialog).getByRole("button", { name: "Create bridge" }));
    await screen.findByText("Chatwoot Desk is connected.");

    // Dismiss creation banner.
    await app.user.click(within(section).getByRole("button", { name: "Done" }));

    // Test connection.
    await app.user.click(within(section).getByRole("button", { name: "Test" }));
    expect(await screen.findByText("Chatwoot Desk answered the connection test.")).toBeDefined();

    // Pause and resume (verify state chips and button labels transition).
    await app.user.click(within(section).getByRole("button", { name: "Pause" }));
    expect(await within(section).findByText("Paused")).toBeDefined();
    const resumeBtn = await within(section).findByRole("button", { name: "Resume" });
    await app.user.click(resumeBtn);
    expect(await within(section).findByText("Active")).toBeDefined();

    // Rotate secret displays new one-time secret banner.
    await app.user.click(within(section).getByRole("button", { name: "Rotate secret" }));
    expect(await within(section).findByText("New webhook secret for Chatwoot Desk")).toBeDefined();

    // Edit bridge: paste Chatwoot's HMAC signing key post-create AND opt in to auto-reply.
    await app.user.click(within(section).getByRole("button", { name: "Edit" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit external channel bridge" });
    await app.user.type(
      within(editDialog).getByLabelText("Chatwoot HMAC signing secret"),
      "test-chatwoot-pasted-hmac-key",
    );
    await app.user.click(within(editDialog).getByRole("switch", { name: "Enable outbound auto-reply" }));
    await app.user.click(within(editDialog).getByRole("button", { name: "Save changes" }));
    expect(await within(section).findByText("Auto-reply on")).toBeDefined();

    // Revoke bridge.
    await app.user.click(within(section).getByRole("button", { name: "Revoke Chatwoot Desk" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Revoke Chatwoot Desk?" });
    await app.user.click(within(confirm).getByRole("button", { name: "Revoke" }));
    expect(await within(section).findByText("No external channel bridges")).toBeDefined();
  });

  test("renders cleanly in pt-BR", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_jonas", languages: ["pt-BR"] });
    const section = await screen.findByRole("region", { name: "Canais externos" });
    expect(within(section).getByText("Nenhuma ponte de canal externo")).toBeDefined();
    expect(within(section).getByRole("button", { name: "Adicionar ponte" })).toBeDefined();
  });
});
