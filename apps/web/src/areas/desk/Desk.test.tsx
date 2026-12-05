import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const WS = "workspace_birchwood";
const DESK = `/workspace/${WS}/desk`;
const BRIDGES = `/workspace/${WS}/settings/bridges`;

describe("Desk 3-pane workspace", () => {
  test("filters queue by platform, status and search", async () => {
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana" });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });

    expect(await within(queue).findByText("Camila Ferreira")).toBeDefined();
    expect(within(queue).getByText("Studio Maré")).toBeDefined();

    await app.user.click(within(queue).getByRole("tab", { name: "Instagram" }));
    await waitFor(() => expect(within(queue).queryByText("Camila Ferreira")).toBeNull());
    expect(within(queue).getByText("Studio Maré")).toBeDefined();

    await app.user.click(within(queue).getByRole("tab", { name: "All" }));
    await app.user.click(within(queue).getByRole("tab", { name: "Pending" }));
    expect(await within(queue).findByText("Rafael Nogueira")).toBeDefined();
    expect(within(queue).getByText(/Orçamento papel couché 170g/)).toBeDefined();

    await app.user.click(within(queue).getByRole("tab", { name: "Resolved" }));
    expect(await within(queue).findByText("Lucas Andrade")).toBeDefined();

    await app.user.click(within(queue).getByRole("tab", { name: "Open" }));
    const search = within(queue).getByRole("searchbox", { name: "Search contact or subject" });
    await app.user.type(search, "Camila");
    await waitFor(() => expect(within(queue).queryByText("Studio Maré")).toBeNull());
    expect(within(queue).getByText("Camila Ferreira")).toBeDefined();
  });

  test("opens conversation, marks read, loads earlier pages and keeps live updates", async () => {
    const server = newServer();
    server.desk.pageLimit = 3;
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });

    await app.user.click(await screen.findByRole("link", { name: /Camila Ferreira/ }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}/conv_wa_1`));
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText(/Perfeito, muito obrigada/);

    await waitFor(() =>
      expect(server.desk.conversations.find((c) => c.id === "conv_wa_1")?.unreadCount).toBe(0),
    );
    expect(within(timeline).queryByText(/pedido #4812 de 500 catálogos/)).toBeNull();

    await app.user.click(await within(timeline).findByRole("button", { name: "Load earlier messages" }));
    expect(await within(timeline).findByText(/Conferi o cronograma da gráfica/)).toBeDefined();
    expect(within(timeline).getByText("Internal note · visible only to team and agents")).toBeDefined();

    await app.user.click(await within(timeline).findByRole("button", { name: "Load earlier messages" }));
    expect(await within(timeline).findByText(/pedido #4812 de 500 catálogos/)).toBeDefined();
    expect(within(timeline).queryByRole("button", { name: "Load earlier messages" })).toBeNull();

    // Live inbound message arrives via realtime without wiping already-loaded earlier messages.
    await act(async () => {
      const sample = server.desk.messages[0];
      if (!sample) throw new Error("missing seeded desk message");
      server.desk.messages.push({
        ...sample,
        id: "msg_wa_live",
        direction: "inbound",
        body: "Recebi o link, obrigada!",
        createdAt: new Date(Date.UTC(2026, 10, 14, 12, 1)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 10, 14, 12, 1)).toISOString(),
      });
      server.emit(WS, {
        type: "desk.message_created",
        conversationId: "conv_wa_1",
        messageId: "msg_wa_live",
      });
    });
    expect(await within(timeline).findByText("Recebi o link, obrigada!")).toBeDefined();
    expect(within(timeline).getByText(/pedido #4812 de 500 catálogos/)).toBeDefined();
  });

  test("switches composer between customer reply and internal note, and inserts draft without auto-sending", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana" });
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText(/Perfeito, muito obrigada/);

    await app.user.click(screen.getByRole("button", { name: "Suggest draft" }));
    const box = await screen.findByRole("textbox", { name: "Reply to customer" });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toContain("Camila Ferreira"));
    expect(app.server.calls.filter((c) => c.method === "createDeskMessage")).toHaveLength(0);

    await app.user.click(screen.getByRole("tab", { name: "Internal note" }));
    expect(screen.getByRole("button", { name: "Save internal note" })).toBeDefined();
    const noteBox = screen.getByRole("textbox", { name: "Internal note" });
    await app.user.clear(noteBox);
    await app.user.type(noteBox, "Checar boleto com financeiro antes de reenviar.");
    await app.user.click(screen.getByRole("button", { name: "Save internal note" }));
    expect(await screen.findByText("Checar boleto com financeiro antes de reenviar.")).toBeDefined();

    const sentCall = app.server.calls.find((c) => c.method === "createDeskMessage");
    expect(sentCall?.params.direction).toBe("internal_note");
  });

  test("shows Retry only on failed outbound messages and never on ambiguous ones", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana" });
    await screen.findByText("Gateway timeout", { exact: false });
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
    expect(app.server.calls.some((c) => c.method === "retryDeskMessage")).toBe(true);

    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    expect(await screen.findByText("Delivery uncertain")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  test("shows paused bridge notice and disables customer replies while allowing internal notes", async () => {
    const app = await renderApp({ path: `${DESK}/conv_fb_1`, signedInAs: "usr_ana" });
    expect(await screen.findByText(/This bridge is paused/)).toBeDefined();
    const box = screen.getByRole("textbox", { name: "Reply to customer" });
    await app.user.type(box, "Oi Marina");
    expect(screen.getByRole("button", { name: "Send to customer" }).hasAttribute("disabled")).toBe(true);

    await app.user.click(screen.getByRole("tab", { name: "Internal note" }));
    expect(screen.getByRole("button", { name: "Save internal note" }).hasAttribute("disabled")).toBe(false);
  });

  test("non-admin member never calls admin-only listDeskBridges", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris" });
    expect(await screen.findByText("Camila Ferreira", { selector: "h2" })).toBeDefined();
    expect(app.server.calls.some((c) => c.method === "listDeskBridges")).toBe(false);
    expect(screen.queryByRole("link", { name: "Manage bridges in Settings" })).toBeNull();
  });
});

describe("Settings -> Bridges", () => {
  test("admin lists, creates, tests, rotates secret, pauses/resumes and revokes bridges with zero Chatwoot copy", async () => {
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas" });
    const list = await screen.findByRole("list", { name: "Desk bridges" });
    expect(within(list).getByText("WhatsApp Comercial")).toBeDefined();
    expect(document.body.textContent?.toLowerCase()).not.toContain("chatwoot");

    // Create a WhatsApp Z-API bridge and inspect one-time secret banner.
    await app.user.click(screen.getByRole("button", { name: "Add bridge" }));
    const dialog = await screen.findByRole("dialog", { name: "Add bridge" });
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Provider" }), "Z-API");
    await app.user.type(within(dialog).getByLabelText("Bridge name"), "WhatsApp Vendas Sul");
    await app.user.type(within(dialog).getByLabelText("Server URL"), "https://api.z-api.example");
    await app.user.type(within(dialog).getByLabelText("Instance ID"), "INST-901");
    await app.user.type(within(dialog).getByLabelText("API token"), "tok-secret-901");
    await app.user.click(within(dialog).getByRole("button", { name: "Create bridge" }));

    expect(await screen.findByText(/Save these webhook credentials now/)).toBeDefined();
    expect(screen.getByText(/^whsec_brg_/)).toBeDefined();
    expect(screen.getByText(/\?token=whsec_brg_/)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));
    expect(screen.queryByText(/Save these webhook credentials now/)).toBeNull();

    // Test, rotate, pause/resume and revoke on the newly created bridge row.
    const row = screen.getByText("WhatsApp Vendas Sul").closest("li") as HTMLElement;
    await app.user.click(within(row).getByRole("button", { name: "Test connection" }));
    expect(await within(row).findByText(/Connected to WhatsApp Vendas Sul/)).toBeDefined();

    await app.user.click(within(row).getByRole("button", { name: "Rotate secret" }));
    const rotateDialog = await screen.findByRole("alertdialog");
    await app.user.click(within(rotateDialog).getByRole("button", { name: "Rotate secret" }));
    expect(await screen.findByText(/Save these webhook credentials now/)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    await app.user.click(within(row).getByRole("button", { name: "Pause" }));
    expect(await within(row).findByText("Paused")).toBeDefined();
    await app.user.click(within(row).getByRole("button", { name: "Resume" }));
    expect(await within(row).findByText("Active")).toBeDefined();

    await app.user.click(within(row).getByRole("button", { name: "Revoke bridge" }));
    const revokeDialog = await screen.findByRole("alertdialog");
    await app.user.click(within(revokeDialog).getByRole("button", { name: "Revoke bridge" }));
    await waitFor(() => expect(screen.queryByText("WhatsApp Vendas Sul")).toBeNull());
  });

  test("email bridge shows Data sources link when no IMAP mailbox exists, and selects one when connected", async () => {
    const server = newServer();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    await screen.findByRole("list", { name: "Desk bridges" });

    await app.user.click(screen.getByRole("button", { name: "Add bridge" }));
    const dialog = await screen.findByRole("dialog", { name: "Add bridge" });
    await app.user.click(within(dialog).getByRole("tab", { name: "Email" }));
    expect(await within(dialog).findByRole("link", { name: "Connect one in Data sources" })).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    server.connections.mail.push({
      id: "mail_desk_1",
      workspaceId: WS,
      address: "suporte@birchwood.example",
      label: "Suporte Birchwood",
      provider: "imap",
      preset: null,
      via: "imap",
      status: "active",
      agents: [],
      confirmActions: [],
      disabledActions: [],
    });

    await app.user.click(screen.getByRole("button", { name: "Add bridge" }));
    const dialog2 = await screen.findByRole("dialog", { name: "Add bridge" });
    await app.user.click(within(dialog2).getByRole("tab", { name: "Email" }));
    const combo = await within(dialog2).findByRole("combobox", { name: "IMAP mailbox" });
    await chooseOption(app, combo, "Suporte Birchwood · suporte@birchwood.example");
    await app.user.type(within(dialog2).getByLabelText("Bridge name"), "E-mail Suporte");
    await app.user.click(within(dialog2).getByRole("button", { name: "Create bridge" }));
    expect(await screen.findByText("E-mail Suporte")).toBeDefined();
  });
});
