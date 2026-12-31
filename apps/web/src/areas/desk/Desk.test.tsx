import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { can } from "@vanr/contract";
import { chooseOption, newServer, renderApp, setViewportWidth } from "../../../test/app.tsx";

const WS = "workspace_birchwood";
const DESK = `/workspace/${WS}/desk`;
const BRIDGES = `/workspace/${WS}/settings/bridges`;

/**
 * A fake server whose WhatsApp and Instagram bridges answer for the Sales sector, which drafts their replies. A
 * sector's members are read as the server answers them (routes/sectors.ts): by its members and the workspace's
 * admins, 403 for anyone else. `failMembers` answers that many reads with a server error first.
 */
function boundServer(options: { failMembers?: number } = {}) {
  const server = newServer();
  for (const bridge of server.desk.bridges)
    if (bridge.id === "brg_wa_uazapi" || bridge.id === "brg_ig_meta") bridge.sectorId = "sec_sales";
  let failing = options.failMembers ?? 0;
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const fetch = original(jar);
    return async (url, init) => {
      const path = new URL(String(url), "https://vanr.test").pathname;
      const members = new RegExp(`^/api/v1/workspaces/${WS}/sectors/([^/]+)/members$`).exec(path);
      if (members === null || (init?.method ?? "GET").toUpperCase() !== "GET") return fetch(url, init);
      const error = (status: number, code: string) =>
        Response.json({ error: { code, message: code } }, { status });
      if (failing > 0) {
        failing -= 1;
        return error(500, "internal");
      }
      const user = server.userOf(jar.session);
      const role = server.state.members.find((m) => m.workspaceId === WS && m.userId === user?.id)?.role;
      const list = server.desk.sectorMembers.filter((m) => m.sectorId === members[1]);
      const inside = list.some((m) => m.userId === user?.id);
      if (role === undefined || (!can(role, "configure") && !inside)) return error(403, "forbidden");
      return Response.json({ members: list });
    };
  };
  return server;
}

describe("Desk queue and conversation", () => {
  test("groups the queue, waiting for a person first, and opens the resolved ones as a view of their own", async () => {
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana" });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });

    const waiting = await within(queue).findByRole("list", { name: "Waiting for a person" });
    expect(within(waiting).getByText("Rafael Nogueira")).toBeDefined();
    const open = within(queue).getByRole("list", { name: "Open" });
    expect(within(open).getByText("Camila Ferreira")).toBeDefined();
    expect(within(open).getByText("Studio Maré")).toBeDefined();
    expect(within(open).getByText(/Podem mandar o boleto atualizado/)).toBeDefined();
    expect(within(queue).queryByText("Lucas Andrade") === null).toBe(true);

    await app.user.click(within(queue).getByRole("link", { name: "Resolved" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?view=resolved`));
    expect(await within(queue).findByText("Lucas Andrade")).toBeDefined();
    expect(within(queue).queryByText("Camila Ferreira") === null).toBe(true);
    await app.user.click(within(queue).getByRole("link", { name: "Open conversations" }));
    expect(await within(queue).findByText("Camila Ferreira")).toBeDefined();
  });

  test("filters the queue by channel from one menu, and by search", async () => {
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana" });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    await within(queue).findByText("Camila Ferreira");

    await app.user.click(within(queue).getByRole("button", { name: "Filter" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Instagram" }));
    await waitFor(() => expect(within(queue).queryByText("Camila Ferreira") === null).toBe(true));
    expect(within(queue).getByText("Studio Maré")).toBeDefined();
    await app.user.click(within(queue).getByRole("button", { name: "Filter: Instagram" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "All channels" }));
    expect(await within(queue).findByText("Camila Ferreira")).toBeDefined();

    await app.user.type(
      within(queue).getByRole("searchbox", { name: "Search contact or subject" }),
      "Camila",
    );
    await waitFor(() => expect(within(queue).queryByText("Studio Maré") === null).toBe(true));
    expect(within(queue).getByText("Camila Ferreira")).toBeDefined();
  });

  test("taking over quiets the sector and makes the conversation the person's; handing back undoes it", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server: boundServer() });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    const updates = () => app.server.calls.filter((c) => c.method === "updateDeskConversation");

    await app.user.click(await screen.findByRole("button", { name: "Take over" }));
    await waitFor(() =>
      expect(updates().find((c) => c.params.autoReplyOverride === "off")?.params.assignedUserId).toBe(
        "usr_ana",
      ),
    );
    await app.user.click(await screen.findByRole("button", { name: "Hand back" }));
    await waitFor(() => expect(updates().some((c) => c.params.autoReplyOverride === "inherit")).toBe(true));
    expect(await screen.findByRole("button", { name: "Take over" })).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Details" }));
    const details = await screen.findByRole("dialog", { name: "Conversation details" });
    const sector = within(details).getByRole("link", {
      name: /Answers here when the bridge's auto-reply is on/,
    });
    expect(sector.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    await app.user.keyboard("{Escape}");

    await app.user.click(screen.getByRole("link", { name: /Marina Costa/ }));
    await screen.findByText("Marina Costa", { selector: "h2" });
    expect(screen.queryByRole("button", { name: "Take over" }) === null).toBe(true);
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
    expect(within(timeline).queryByText(/pedido #4812 de 500 catálogos/) === null).toBe(true);

    await app.user.click(await within(timeline).findByRole("button", { name: "Load earlier messages" }));
    expect(await within(timeline).findByText(/Conferi o cronograma da gráfica/)).toBeDefined();
    expect(
      within(timeline).getByText("Internal note · visible only to the team and the agent"),
    ).toBeDefined();

    await app.user.click(await within(timeline).findByRole("button", { name: "Load earlier messages" }));
    expect(await within(timeline).findByText(/pedido #4812 de 500 catálogos/)).toBeDefined();
    expect(within(timeline).queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);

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
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server: boundServer() });
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText(/Perfeito, muito obrigada/);

    await app.user.click(screen.getByRole("button", { name: "Suggest draft" }));
    const box = await screen.findByRole("textbox", { name: "Reply to customer" });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toContain("Camila Ferreira"));
    expect(app.server.calls.filter((c) => c.method === "createDeskMessage")).toHaveLength(0);

    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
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
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true));
    expect(app.server.calls.some((c) => c.method === "retryDeskMessage")).toBe(true);

    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    expect(await screen.findByText("Delivery uncertain")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true);
  });

  test("shows paused bridge notice and disables customer replies while allowing internal notes", async () => {
    const app = await renderApp({ path: `${DESK}/conv_fb_1`, signedInAs: "usr_ana" });
    expect(await screen.findByText(/This bridge is paused/)).toBeDefined();
    const box = screen.getByRole("textbox", { name: "Reply to customer" });
    await app.user.type(box, "Oi Marina");
    expect(screen.getByRole("button", { name: "Send to customer" }).hasAttribute("disabled")).toBe(true);

    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    const noteBox = screen.getByRole("textbox", { name: "Internal note" }) as HTMLTextAreaElement;
    expect(noteBox.value).toBe("");
    expect(screen.getByRole("button", { name: "Save internal note" }).hasAttribute("disabled")).toBe(true);
    await app.user.type(noteBox, "Checar disponibilidade com a expedição.");
    expect(screen.getByRole("button", { name: "Save internal note" }).hasAttribute("disabled")).toBe(false);
  });

  test("keeps internal note and reply drafts separate and guards delayed Suggest draft", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server: boundServer() });
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText(/Perfeito, muito obrigada/);

    // Private note text never leaks into customer reply when switching tabs.
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    const noteBox = screen.getByRole("textbox", { name: "Internal note" }) as HTMLTextAreaElement;
    await app.user.type(noteBox, "Cliente pediu desconto interno de 10%.");
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    const replyBox = screen.getByRole("textbox", { name: "Reply to customer" }) as HTMLTextAreaElement;
    expect(replyBox.value).toBe("");
    expect(screen.getByRole("button", { name: "Send to customer" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    expect((screen.getByRole("textbox", { name: "Internal note" }) as HTMLTextAreaElement).value).toBe(
      "Cliente pediu desconto interno de 10%.",
    );

    // Delayed Suggest draft while switching to Internal note never overwrites noteBody.
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    const held1 = app.server.hold("createDeskDraft");
    await app.user.click(screen.getByRole("button", { name: "Suggest draft" }));
    await waitFor(() =>
      expect(app.server.calls.filter((c) => c.method === "createDeskDraft")).toHaveLength(1),
    );
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    await app.user.type(screen.getByRole("textbox", { name: "Internal note" }), " Conferir margem.");
    await act(async () => {
      held1.release();
    });
    await screen.findByText("Draft inserted for your review.");
    expect((screen.getByRole("textbox", { name: "Internal note" }) as HTMLTextAreaElement).value).toBe(
      "Cliente pediu desconto interno de 10%. Conferir margem.",
    );
    await app.user.click(screen.getByRole("switch", { name: "Internal note" }));
    expect(
      (screen.getByRole("textbox", { name: "Reply to customer" }) as HTMLTextAreaElement).value,
    ).toContain("Camila Ferreira");

    const held2 = app.server.hold("createDeskDraft");
    await app.user.click(screen.getByRole("button", { name: "Suggest draft" }));
    await waitFor(() =>
      expect(app.server.calls.filter((c) => c.method === "createDeskDraft")).toHaveLength(2),
    );
    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    await screen.findByText("Studio Maré", { selector: "h2" });
    const igBox = screen.getByRole("textbox", { name: "Reply to customer" }) as HTMLTextAreaElement;
    await app.user.type(igBox, "Resposta manual para Studio Maré");
    await act(async () => {
      held2.release();
    });
    await waitFor(() => expect(igBox.value).toBe("Resposta manual para Studio Maré"));
  });

  test("preserves 33+ loaded messages across send and realtime and reconciles older retried messages", async () => {
    const server = newServer();
    server.desk.pageLimit = 30;
    const baseMs = Date.UTC(2026, 10, 14, 10, 0);
    server.desk.messages = server.desk.messages.filter((m) => m.conversationId !== "conv_wa_1");
    for (let i = 1; i <= 33; i += 1) {
      const id = `msg_hist_${String(i).padStart(2, "0")}`;
      const ts = new Date(baseMs + i * 60_000).toISOString();
      const failedOlder = i === 2;
      const pendingOlder = i === 3;
      server.desk.messages.push({
        id,
        workspaceId: WS,
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
        destinationEpoch: 1,
        direction: failedOlder || pendingOlder ? "outbound" : i % 2 === 0 ? "outbound" : "inbound",
        senderType: failedOlder || pendingOlder || i % 2 === 0 ? "person" : "contact",
        senderId: null,
        senderName: failedOlder || pendingOlder || i % 2 === 0 ? "Ana Beatriz Souza" : "Camila Ferreira",
        body: `Mensagem histórica ${String(i).padStart(2, "0")}`,
        attachments: [],
        externalMessageId: `ext_${id}`,
        untrustedMeta: null,
        deliveryStatus: failedOlder ? "failed" : pendingOlder ? "pending" : i % 2 === 0 ? "sent" : "received",
        deliveryAttempts: failedOlder || pendingOlder ? 1 : 0,
        deliveryError: failedOlder ? "Older gateway timeout" : null,
        runId: null,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText("Mensagem histórica 33");
    expect(within(timeline).getAllByRole("article")).toHaveLength(30);

    await app.user.click(within(timeline).getByRole("button", { name: "Load earlier messages" }));
    await within(timeline).findByText("Mensagem histórica 01");
    expect(within(timeline).getAllByRole("article")).toHaveLength(33);
    expect(within(timeline).queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);

    const box = screen.getByRole("textbox", { name: "Reply to customer" });
    await app.user.type(box, "Mensagem nova 34");
    await app.user.click(screen.getByRole("button", { name: "Send to customer" }));
    await within(timeline).findByText("Mensagem nova 34");
    await waitFor(() => expect(within(timeline).getAllByRole("article")).toHaveLength(34));
    expect(within(timeline).getByText("Mensagem histórica 01")).toBeDefined();
    expect(within(timeline).getByText("Mensagem histórica 04")).toBeDefined();

    await act(async () => {
      const ts = new Date(baseMs + 36 * 60_000).toISOString();
      server.desk.messages.push({
        id: "msg_hist_35",
        workspaceId: WS,
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
        destinationEpoch: 1,
        direction: "inbound",
        senderType: "contact",
        senderId: null,
        senderName: "Camila Ferreira",
        body: "Mensagem realtime 35",
        attachments: [],
        externalMessageId: "ext_msg_hist_35",
        untrustedMeta: null,
        deliveryStatus: "received",
        deliveryAttempts: 0,
        deliveryError: null,
        runId: null,
        createdAt: ts,
        updatedAt: ts,
      });
      server.emit(WS, {
        type: "desk.message_created",
        conversationId: "conv_wa_1",
        messageId: "msg_hist_35",
      });
    });
    await within(timeline).findByText("Mensagem realtime 35");
    await waitFor(() => expect(within(timeline).getAllByRole("article")).toHaveLength(35));
    expect(within(timeline).getByText("Mensagem histórica 01")).toBeDefined();
    expect(within(timeline).getByText("Mensagem histórica 04")).toBeDefined();
    expect(within(timeline).getByText("Mensagem histórica 05")).toBeDefined();

    // Retry failed message on older page (msg_hist_02) immediately removes Retry and leaves it delivered.
    await within(timeline).findByText("Older gateway timeout", { exact: false });
    await app.user.click(within(timeline).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(timeline).queryByRole("button", { name: "Retry" }) === null).toBe(true),
    );
    expect(within(timeline).queryByText("Older gateway timeout", { exact: false }) === null).toBe(true);

    const msg3Article = within(timeline).getByText("Mensagem histórica 03").closest("article") as HTMLElement;
    expect(within(msg3Article).getByText("Sending")).toBeDefined();
    await act(async () => {
      const m3 = server.desk.messages.find((m) => m.id === "msg_hist_03");
      if (!m3) throw new Error("missing msg_hist_03");
      m3.deliveryStatus = "sent";
      m3.updatedAt = new Date(baseMs + 37 * 60_000).toISOString();
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
      });
    });
    await waitFor(() => expect(within(msg3Article).queryByText(/^(Sending|Failed)$/) === null).toBe(true));

    // Failed row at the start of the latest page (msg_hist_06) evicted by an inbound message
    // while a separate retry emits desk.conversation_updated during the in-flight latest-page refresh.
    const m6 = server.desk.messages.find((m) => m.id === "msg_hist_06");
    if (!m6) throw new Error("missing msg_hist_06");
    m6.direction = "outbound";
    m6.senderType = "person";
    m6.deliveryStatus = "failed";
    m6.deliveryError = "Boundary timeout";
    await act(async () => {
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
      });
    });
    const msg6Article = within(timeline).getByText("Mensagem histórica 06").closest("article") as HTMLElement;
    await within(msg6Article).findByRole("button", { name: "Retry" });

    // Hold the next latest-page refetch while inbound msg 36 pushes msg_hist_06 off the latest 30 rows
    // and a separate server-side retry settles msg_hist_06 to sent.
    const heldRefresh = server.hold("listDeskMessages");
    await act(async () => {
      const ts = new Date(baseMs + 38 * 60_000).toISOString();
      server.desk.messages.push({
        id: "msg_hist_36",
        workspaceId: WS,
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
        destinationEpoch: 1,
        direction: "inbound",
        senderType: "contact",
        senderId: null,
        senderName: "Camila Ferreira",
        body: "Mensagem inbound 36",
        attachments: [],
        externalMessageId: "ext_msg_hist_36",
        untrustedMeta: null,
        deliveryStatus: "received",
        deliveryAttempts: 0,
        deliveryError: null,
        runId: null,
        createdAt: ts,
        updatedAt: ts,
      });
      server.emit(WS, {
        type: "desk.message_created",
        conversationId: "conv_wa_1",
        messageId: "msg_hist_36",
      });
      m6.deliveryStatus = "sent";
      m6.deliveryError = null;
      m6.updatedAt = new Date(baseMs + 39 * 60_000).toISOString();
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
      });
    });
    await act(async () => {
      heldRefresh.release();
    });
    await within(timeline).findByText("Mensagem inbound 36");
    await waitFor(() =>
      expect(within(msg6Article).queryByRole("button", { name: "Retry" }) === null).toBe(true),
    );
    await waitFor(() => expect(within(msg6Article).queryByText(/^(Sending|Failed)$/) === null).toBe(true));
  });

  test("reconciling an evicted row does not inject unseen older history ahead of the pagination cursor", async () => {
    const server = newServer();
    server.desk.pageLimit = 30;
    server.desk.messages = server.desk.messages.filter((m) => m.conversationId !== "conv_wa_1");
    const baseMs = Date.now() - 120 * 60_000;
    for (let i = 1; i <= 33; i += 1) {
      const ts = new Date(baseMs + i * 60_000).toISOString();
      const boundaryFailed = i === 4;
      server.desk.messages.push({
        id: `msg_r3_${String(i).padStart(2, "0")}`,
        workspaceId: WS,
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
        destinationEpoch: 1,
        direction: boundaryFailed || i % 2 === 0 ? "outbound" : "inbound",
        senderType: boundaryFailed || i % 2 === 0 ? "person" : "contact",
        senderId: null,
        senderName: boundaryFailed || i % 2 === 0 ? "Ana Beatriz Souza" : "Camila Ferreira",
        body: `Mensagem cursor ${String(i).padStart(2, "0")}`,
        attachments: [],
        externalMessageId: `ext_r3_${i}`,
        untrustedMeta: null,
        deliveryStatus: boundaryFailed ? "failed" : i % 2 === 0 ? "sent" : "received",
        deliveryAttempts: boundaryFailed ? 1 : 0,
        deliveryError: boundaryFailed ? "Gateway timeout" : null,
        runId: null,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });
    await within(timeline).findByText("Mensagem cursor 33");
    expect(within(timeline).getAllByRole("article")).toHaveLength(30);
    expect(within(timeline).queryByText("Mensagem cursor 01") === null).toBe(true);
    const msg4Article = within(timeline).getByText("Mensagem cursor 04").closest("article") as HTMLElement;
    expect(within(msg4Article).getByRole("button", { name: "Retry" })).toBeDefined();

    const heldRefresh = server.hold("listDeskMessages");
    await act(async () => {
      const ts = new Date(baseMs + 34 * 60_000).toISOString();
      server.desk.messages.push({
        id: "msg_r3_34",
        workspaceId: WS,
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
        destinationEpoch: 1,
        direction: "inbound",
        senderType: "contact",
        senderId: null,
        senderName: "Camila Ferreira",
        body: "Mensagem cursor 34",
        attachments: [],
        externalMessageId: "ext_r3_34",
        untrustedMeta: null,
        deliveryStatus: "received",
        deliveryAttempts: 0,
        deliveryError: null,
        runId: null,
        createdAt: ts,
        updatedAt: ts,
      });
      server.emit(WS, {
        type: "desk.message_created",
        conversationId: "conv_wa_1",
        messageId: "msg_r3_34",
      });
      const m4 = server.desk.messages.find((m) => m.id === "msg_r3_04");
      if (!m4) throw new Error("missing msg_r3_04");
      m4.deliveryStatus = "sent";
      m4.deliveryError = null;
      m4.updatedAt = new Date(baseMs + 35 * 60_000).toISOString();
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_1",
        bridgeId: "brg_wa_uazapi",
      });
    });
    await act(async () => {
      heldRefresh.release();
    });
    await within(timeline).findByText("Mensagem cursor 34");
    await waitFor(() =>
      expect(within(msg4Article).queryByRole("button", { name: "Retry" }) === null).toBe(true),
    );
    await waitFor(() => expect(within(msg4Article).queryByText(/^(Sending|Failed)$/) === null).toBe(true));

    // Unseen history (01..03) must NOT have been injected ahead of the cursor (31 visible, not 34).
    expect(within(timeline).getAllByRole("article")).toHaveLength(31);
    expect(within(timeline).queryByText("Mensagem cursor 01") === null).toBe(true);
    expect(within(timeline).queryByText("Mensagem cursor 03") === null).toBe(true);

    await app.user.click(within(timeline).getByRole("button", { name: "Load earlier messages" }));
    await within(timeline).findByText("Mensagem cursor 01");
    expect(within(timeline).getAllByRole("article")).toHaveLength(34);
    expect(within(timeline).queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);
  });

  test("opens timeline scrolled to latest message and preserves scroll anchor on Load earlier", async () => {
    const server = newServer();
    server.desk.pageLimit = 3;
    const heldInitial = server.hold("listDeskMessages");
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    await waitFor(() => expect(server.calls.some((c) => c.method === "listDeskMessages")).toBe(true));
    const timeline = await screen.findByRole("log", { name: "Conversation timeline" });

    let scrollTop = 0;
    Object.defineProperty(timeline, "scrollHeight", {
      get: () => timeline.querySelectorAll("article").length * 250,
      configurable: true,
    });
    Object.defineProperty(timeline, "clientHeight", { get: () => 400, configurable: true });
    Object.defineProperty(timeline, "scrollTop", {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
      configurable: true,
    });

    await act(async () => {
      heldInitial.release();
    });
    await within(timeline).findByText(/Perfeito, muito obrigada/);
    expect(scrollTop).toBe(750);

    scrollTop = 20;
    await app.user.click(within(timeline).getByRole("button", { name: "Load earlier messages" }));
    await within(timeline).findByText(/Conferi o cronograma da gráfica/);
    expect(scrollTop).toBe(770);
  });

  test("opens the details drawer with the contact and its handling at 390px viewport", async () => {
    await setViewportWidth(390);
    try {
      const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana" });
      await screen.findByText("Camila Ferreira", { selector: "h2" });

      await app.user.click(screen.getByRole("button", { name: "Details" }));
      const drawer = await screen.findByRole("dialog", { name: "Conversation details" });
      expect(within(drawer).getByText("+55 11 98412-3310")).toBeDefined();
      expect(within(drawer).getByText("WhatsApp Comercial · Active")).toBeDefined();
      expect(within(drawer).queryByText("Platform") === null).toBe(true);
      expect(within(drawer).getByRole("combobox", { name: "Status" })).toBeDefined();
    } finally {
      await setViewportWidth(1280);
    }
  });

  test("the bridge's sector writes the drafts: an unbound bridge says so, and only its members and admins ask", async () => {
    const server = boundServer();
    const app = await renderApp({ path: `${DESK}/conv_fb_1`, signedInAs: "usr_ana", server });
    await screen.findByText("Marina Costa", { selector: "h2" });
    expect(
      screen.getByText("Bind this bridge to a sector to ask for drafts: the sector writes them."),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Suggest draft" }).hasAttribute("disabled")).toBe(true);
    app.unmount();

    const outsider = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris", server });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    expect(
      await screen.findByText(
        "Only the members of this bridge's sector and workspace admins ask for its drafts.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Suggest draft" }).hasAttribute("disabled")).toBe(true);
    outsider.unmount();

    server.desk.sectorMembers.push({
      sectorId: "sec_sales",
      userId: "usr_iris",
      role: "member",
      createdAt: "",
    });
    const member = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris", server });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    const suggest = screen.getByRole("button", { name: "Suggest draft" });
    await waitFor(() => expect(suggest.hasAttribute("disabled")).toBe(false));
    await member.user.click(suggest);
    const box = screen.getByRole("textbox", { name: "Reply to customer" }) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toContain("Camila Ferreira"));
    expect(server.calls.filter((c) => c.method === "createDeskDraft").at(-1)?.params.agentId).toBeUndefined();
    expect(screen.queryByRole("combobox", { name: "Agent" }) === null).toBe(true);
  });

  test("taken out of the sector, a member can no longer ask for a draft, without a reload", async () => {
    const server = boundServer();
    server.desk.sectorMembers.push({
      sectorId: "sec_sales",
      userId: "usr_iris",
      role: "member",
      createdAt: "",
    });
    await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris", server });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    const suggest = screen.getByRole("button", { name: "Suggest draft" });
    await waitFor(() => expect(suggest.hasAttribute("disabled")).toBe(false));

    // The refetch the sector's change sets off is refused; the members list from before must not count.
    server.desk.sectorMembers = [];
    await act(async () => server.emit(WS, { type: "sector.updated", sectorId: "sec_sales" }));
    await waitFor(() => expect(suggest.hasAttribute("disabled")).toBe(true));
    expect(
      screen.getByText("Only the members of this bridge's sector and workspace admins ask for its drafts."),
    ).toBeDefined();
  });

  test("a members list that fails to load says so apart from being outside, and can be retried", async () => {
    const server = boundServer({ failMembers: 4 });
    server.desk.sectorMembers.push({
      sectorId: "sec_sales",
      userId: "usr_iris",
      role: "member",
      createdAt: "",
    });
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris", server });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Whether you can ask for drafts could not be checked.");
    expect(
      screen.queryByText(
        "Only the members of this bridge's sector and workspace admins ask for its drafts.",
      ) === null,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Suggest draft" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Suggest draft" }).hasAttribute("disabled")).toBe(false),
    );
  });

  test("non-admin member never calls admin-only listDeskBridges", async () => {
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_iris" });
    expect(await screen.findByText("Camila Ferreira", { selector: "h2" })).toBeDefined();
    expect(app.server.calls.some((c) => c.method === "listDeskBridges")).toBe(false);
    expect(screen.queryByRole("link", { name: "Manage bridges in Settings" }) === null).toBe(true);
  });

  test("persists operational filters in URL and restores them on direct navigation", async () => {
    const server = newServer();
    for (const bridge of server.desk.bridges) {
      if (bridge.id === "brg_wa_uazapi" || bridge.id === "brg_ig_meta") bridge.sectorId = "sec_sales";
      if (bridge.id === "brg_fb_meta") bridge.sectorId = "sec_support";
    }
    for (const c of server.desk.conversations) {
      if (c.id === "conv_wa_1") c.pauseReason = "takeover";
      if (c.id === "conv_ig_1") {
        c.assignedUserId = null;
        c.pauseReason = "handoff";
      }
      if (c.id === "conv_fb_1") c.pauseReason = "handoff";
    }
    const baseAt = "2026-11-14T11:00:00.000Z";
    const mkSector = (id: string, name: string) => ({
      id,
      archivedAt: null,
      budgetPerMonthUsd: null,
      createdAt: baseAt,
      description: "",
      executionProfile: {},
      name,
      pausedAt: null,
      pausedReason: null,
      policy: {},
      slug: id,
      status: "active",
      updatedAt: baseAt,
    });
    const original = server.fetch.bind(server);
    server.fetch = (jar) => {
      const fetch = original(jar);
      return async (url, init) => {
        const path = new URL(String(url), "https://vanr.test").pathname;
        if (path === `/api/v1/workspaces/${WS}/sectors` && (init?.method ?? "GET").toUpperCase() === "GET") {
          return Response.json({
            sectors: [mkSector("sec_sales", "Sales"), mkSector("sec_support", "Support")],
          });
        }
        return fetch(url, init);
      };
    };

    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    await within(queue).findByText("Camila Ferreira");

    await app.user.click(within(queue).getByRole("button", { name: "Mine" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?assignee=mine`));
    await waitFor(() => expect(within(queue).queryByText("Studio Maré") === null).toBe(true));
    expect(within(queue).getByText("Camila Ferreira")).toBeDefined();
    expect(within(queue).getByText("Rafael Nogueira")).toBeDefined();

    await app.user.click(within(queue).getByRole("button", { name: "Unassigned" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?assignee=unassigned`));
    await waitFor(() => expect(within(queue).queryByText("Camila Ferreira") === null).toBe(true));
    expect(within(queue).getByText("Studio Maré")).toBeDefined();
    expect(within(queue).getByText("Marina Costa")).toBeDefined();

    await app.user.click(within(queue).getByRole("button", { name: "Filter" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Sales" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?assignee=unassigned&sectorId=sec_sales`));
    await waitFor(() => expect(within(queue).queryByText("Marina Costa") === null).toBe(true));
    expect(within(queue).getByText("Studio Maré")).toBeDefined();

    await app.user.click(within(queue).getByRole("button", { name: "Filter: Sales" }));
    await app.user.click(await screen.findByRole("menuitemradio", { name: "Handoff" }));
    await waitFor(() =>
      expect(app.address()).toBe(`${DESK}?assignee=unassigned&sectorId=sec_sales&pauseReason=handoff`),
    );

    await app.user.type(
      within(queue).getByRole("searchbox", { name: "Search contact or subject" }),
      "Studio",
    );
    await waitFor(() =>
      expect(app.address()).toBe(
        `${DESK}?assignee=unassigned&sectorId=sec_sales&pauseReason=handoff&q=Studio`,
      ),
    );
    await app.user.click(within(queue).getByRole("link", { name: /Studio Maré/ }));
    await waitFor(() =>
      expect(app.address()).toBe(
        `${DESK}/conv_ig_1?assignee=unassigned&sectorId=sec_sales&pauseReason=handoff&q=Studio`,
      ),
    );
    app.unmount();

    const restored = await renderApp({
      path: `${DESK}?assignee=unassigned&pauseReason=handoff&sectorId=sec_sales&platform=invalid`,
      signedInAs: "usr_ana",
      server,
    });
    const restoredQueue = await screen.findByRole("region", { name: "Conversation queue" });
    expect(await within(restoredQueue).findByText("Studio Maré")).toBeDefined();
    expect(within(restoredQueue).queryByText("Camila Ferreira") === null).toBe(true);
    expect(within(restoredQueue).queryByText("Marina Costa") === null).toBe(true);
    expect(
      within(restoredQueue).getByRole("button", { name: "Unassigned" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(within(restoredQueue).getByRole("button", { name: "Filter: Sales · Handoff" })).toBeDefined();
    restored.unmount();
  });

  test("paginates waiting and open sections independently with Load more and resets on filter change", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    server.desk.conversations = [];
    const baseMs = Date.UTC(2026, 10, 14, 10, 0);
    for (let i = 1; i <= 5; i += 1) {
      const pTs = new Date(baseMs + i * 60_000).toISOString();
      server.desk.conversations.push({
        id: `conv_p_${i}`,
        workspaceId: WS,
        bridgeId: "brg_wa_uazapi",
        platform: "whatsapp",
        destinationEpoch: 1,
        externalKey: `p_${i}`,
        contactName: `Pending ${i}`,
        contactHandle: `+55110000000${i}`,
        contactAvatarUrl: null,
        subject: null,
        status: "pending",
        assignedUserId: i <= 2 ? "usr_ana" : null,
        autoReplyOverride: "inherit",
        unreadCount: 0,
        lastMessageAt: pTs,
        lastMessagePreview: `Waiting preview ${i}`,
        createdAt: pTs,
        updatedAt: pTs,
      });
      const oTs = new Date(baseMs + (10 + i) * 60_000).toISOString();
      server.desk.conversations.push({
        id: `conv_o_${i}`,
        workspaceId: WS,
        bridgeId: "brg_wa_uazapi",
        platform: "whatsapp",
        destinationEpoch: 1,
        externalKey: `o_${i}`,
        contactName: `Open ${i}`,
        contactHandle: `+55119999000${i}`,
        contactAvatarUrl: null,
        subject: null,
        status: "open",
        assignedUserId: i <= 2 ? "usr_ana" : null,
        autoReplyOverride: "inherit",
        unreadCount: 0,
        lastMessageAt: oTs,
        lastMessagePreview: `Open preview ${i}`,
        createdAt: oTs,
        updatedAt: oTs,
      });
    }

    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    const waitingEl = queue.querySelector('[data-section="waiting"]') as HTMLElement;
    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    await within(waitingEl).findByText("Pending 1");
    expect(within(waitingEl).getByText("Pending 2")).toBeDefined();
    expect(within(waitingEl).queryByText("Pending 3") === null).toBe(true);
    expect(within(openEl).getByText("Open 5")).toBeDefined();
    expect(within(openEl).getByText("Open 4")).toBeDefined();
    expect(within(openEl).queryByText("Open 3") === null).toBe(true);

    await app.user.click(within(waitingEl).getByRole("button", { name: "Load more" }));
    await within(waitingEl).findByText("Pending 3");
    expect(within(waitingEl).getByText("Pending 4")).toBeDefined();
    expect(within(waitingEl).getAllByText(/^Pending \d$/)).toHaveLength(4);
    expect(within(waitingEl).queryByText("Pending 5") === null).toBe(true);

    await app.user.click(within(waitingEl).getByRole("button", { name: "Load more" }));
    await within(waitingEl).findByText("Pending 5");
    expect(within(waitingEl).getAllByText(/^Pending \d$/)).toHaveLength(5);
    expect(within(waitingEl).queryByRole("button", { name: "Load more" }) === null).toBe(true);

    expect(within(openEl).getByRole("button", { name: "Load more" })).toBeDefined();
    await app.user.click(within(openEl).getByRole("button", { name: "Load more" }));
    await within(openEl).findByText("Open 3");
    expect(within(openEl).getByText("Open 2")).toBeDefined();

    await app.user.click(within(queue).getByRole("button", { name: "Mine" }));
    await waitFor(() => {
      const nextOpen = queue.querySelector('[data-section="open"]') as HTMLElement;
      expect(within(nextOpen).queryByText("Open 5") === null).toBe(true);
      expect(within(nextOpen).getByText("Open 2")).toBeDefined();
      expect(within(nextOpen).queryByRole("button", { name: "Load more" }) === null).toBe(true);
    });

    await app.user.click(within(queue).getByRole("button", { name: "Unassigned" }));
    await waitFor(() => {
      const nextOpen = queue.querySelector('[data-section="open"]') as HTMLElement;
      expect(within(nextOpen).getAllByText(/^Open \d$/)).toHaveLength(2);
      expect(within(nextOpen).getByText("Open 5")).toBeDefined();
      expect(within(nextOpen).getByText("Open 4")).toBeDefined();
      expect(within(nextOpen).queryByText("Open 3") === null).toBe(true);
      expect(within(nextOpen).getByRole("button", { name: "Load more" })).toBeDefined();
    });

    await app.user.click(within(queue).getByRole("button", { name: "Unassigned" }));
    await waitFor(() => {
      const nextOpen = queue.querySelector('[data-section="open"]') as HTMLElement;
      expect(within(nextOpen).getAllByText(/^Open \d$/)).toHaveLength(4);
      expect(within(nextOpen).getByRole("button", { name: "Load more" })).toBeDefined();
    });
  });

  test("keeps already-loaded rows and shows an error toast when Load more fails", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    server.force(
      "listDeskConversations",
      { kind: "error", status: 500, code: "internal" },
      4,
      (params) => typeof params.cursor === "string",
    );
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    await within(openEl).findByText("Camila Ferreira");
    expect(within(openEl).getByText("Studio Maré")).toBeDefined();
    expect(within(openEl).queryByText("Marina Costa") === null).toBe(true);

    await app.user.click(within(openEl).getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(screen.getAllByRole("status").length).toBeGreaterThan(0));
    expect(within(openEl).getByText("Camila Ferreira")).toBeDefined();
    expect(within(openEl).getByText("Studio Maré")).toBeDefined();
    expect(within(openEl).getByRole("button", { name: "Load more" })).toBeDefined();
  });

  test("reconciles all loaded Open pages when a newer open conversation arrives over realtime", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    await within(openEl).findByText("Camila Ferreira");
    expect(within(openEl).getByText("Studio Maré")).toBeDefined();
    expect(within(openEl).queryByText("Marina Costa") === null).toBe(true);

    await app.user.click(within(openEl).getByRole("button", { name: "Load more" }));
    await within(openEl).findByText("Marina Costa");

    await act(async () => {
      const sample = server.desk.conversations.find((c) => c.id === "conv_wa_1");
      if (!sample) throw new Error("missing conv_wa_1");
      const newerAt = new Date(
        Date.parse(sample.lastMessageAt ?? sample.createdAt) + 6 * 60_000,
      ).toISOString();
      server.desk.conversations.push({
        ...sample,
        id: "conv_wa_new",
        externalKey: "new-open-contact",
        contactName: "Nova Cliente",
        contactHandle: "+55 11 90000-1234",
        lastMessageAt: newerAt,
        createdAt: newerAt,
        updatedAt: newerAt,
      });
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_new",
        bridgeId: "brg_wa_uazapi",
      });
    });

    await within(openEl).findByText("Nova Cliente");
    expect(within(openEl).getByText("Camila Ferreira")).toBeDefined();
    expect(within(openEl).getByText("Studio Maré")).toBeDefined();
    expect(within(openEl).getByText("Marina Costa")).toBeDefined();
  });

  test("moves a conversation loaded on page 2 from Open to Waiting on realtime update", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    const waitingEl = queue.querySelector('[data-section="waiting"]') as HTMLElement;
    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    await within(openEl).findByText("Camila Ferreira");
    expect(within(openEl).queryByText("Marina Costa") === null).toBe(true);

    await app.user.click(within(openEl).getByRole("button", { name: "Load more" }));
    await within(openEl).findByText("Marina Costa");

    await act(async () => {
      const marina = server.desk.conversations.find((c) => c.id === "conv_fb_1");
      if (!marina) throw new Error("missing conv_fb_1");
      marina.status = "pending";
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_fb_1",
        bridgeId: "brg_fb_meta",
      });
    });

    await within(waitingEl).findByText("Marina Costa");
    await waitFor(() => expect(within(openEl).queryByText("Marina Costa") === null).toBe(true));
  });

  test("preserves Mine filter on Back to queue", async () => {
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana" });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    await within(queue).findByText("Camila Ferreira");

    await app.user.click(within(queue).getByRole("button", { name: "Mine" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?assignee=mine`));
    await waitFor(() => expect(within(queue).queryByText("Studio Maré") === null).toBe(true));

    await app.user.click(within(queue).getByRole("link", { name: /Camila Ferreira/ }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}/conv_wa_1?assignee=mine`));
    await screen.findByText("Camila Ferreira", { selector: "h2" });

    await app.user.click(screen.getByRole("button", { name: "Back to queue" }));
    await waitFor(() => expect(app.address()).toBe(`${DESK}?assignee=mine`));
    const backQueue = await screen.findByRole("region", { name: "Conversation queue" });
    expect(within(backQueue).getByRole("button", { name: "Mine" }).getAttribute("aria-pressed")).toBe("true");
    await within(backQueue).findByText("Camila Ferreira");
    expect(within(backQueue).queryByText("Studio Maré") === null).toBe(true);
  });

  test("disables Load more during a realtime refresh so in-flight updates are not canceled", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    const app = await renderApp({ path: DESK, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("region", { name: "Conversation queue" });
    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    await within(openEl).findByText("Camila Ferreira");
    const loadMoreBtn = within(openEl).getByRole("button", { name: "Load more" });
    expect(loadMoreBtn.hasAttribute("disabled")).toBe(false);

    const callsBefore = server.calls.filter((c) => c.method === "listDeskConversations").length;
    const held = server.hold("listDeskConversations");
    await act(async () => {
      const sample = server.desk.conversations.find((c) => c.id === "conv_wa_1");
      if (!sample) throw new Error("missing conv_wa_1");
      const newerAt = new Date(
        Date.parse(sample.lastMessageAt ?? sample.createdAt) + 6 * 60_000,
      ).toISOString();
      server.desk.conversations.push({
        ...sample,
        id: "conv_wa_refresh",
        externalKey: "refresh-open-contact",
        contactName: "Cliente Recente",
        contactHandle: "+55 11 91111-2222",
        lastMessageAt: newerAt,
        createdAt: newerAt,
        updatedAt: newerAt,
      });
      server.emit(WS, {
        type: "desk.conversation_updated",
        conversationId: "conv_wa_refresh",
        bridgeId: "brg_wa_uazapi",
      });
    });

    await waitFor(() =>
      expect(within(openEl).getByRole("button", { name: "Load more" }).hasAttribute("disabled")).toBe(true),
    );
    const callsDuring = server.calls.filter((c) => c.method === "listDeskConversations");
    expect(callsDuring.length).toBeGreaterThan(callsBefore);
    expect(callsDuring.slice(callsBefore).every((c) => c.params.cursor === undefined)).toBe(true);

    await act(async () => {
      held.release();
    });

    await within(openEl).findByText("Cliente Recente");
    await waitFor(() =>
      expect(within(openEl).getByRole("button", { name: "Load more" }).hasAttribute("disabled")).toBe(false),
    );
    await app.user.click(within(openEl).getByRole("button", { name: "Load more" }));
    await within(openEl).findByText("Studio Maré");
    expect(within(openEl).getByText("Marina Costa")).toBeDefined();
    expect(within(openEl).getByText("Cliente Recente")).toBeDefined();
    expect(within(openEl).getByText("Camila Ferreira")).toBeDefined();
  });
});

describe("Settings -> Bridges", () => {
  const absent = (el: HTMLElement | null) => expect(el === null).toBe(true);
  const group = async (app: Awaited<ReturnType<typeof renderApp>>, label: string) => {
    const open = screen.queryByRole("group", { name: label });
    if (open !== null) return open;
    const list = await screen.findByRole("region", { name: "Desk bridges" });
    await app.user.click(within(list).getByRole("link", { name: new RegExp(`^${label}`) }));
    return screen.findByRole("group", { name: label });
  };

  test("admin lists, connects, tests, rotates secret, turns off and on and revokes bridges with zero Chatwoot copy", async () => {
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas" });
    const list = await screen.findByRole("region", { name: "Desk bridges" });
    expect(within(list).getByText("WhatsApp Comercial")).toBeDefined();
    expect(document.body.textContent?.toLowerCase()).not.toContain("chatwoot");

    await app.user.click(screen.getByRole("button", { name: "Connect a bridge" }));
    let dialog = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await app.user.click(within(dialog).getByRole("button", { name: /^WhatsApp/ }));
    dialog = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await chooseOption(app, await within(dialog).findByRole("combobox", { name: "Provider" }), "Z-API");
    await app.user.type(within(dialog).getByLabelText("Bridge name"), "WhatsApp Vendas Sul");
    await app.user.type(within(dialog).getByLabelText("Server URL"), "https://api.z-api.example");
    await app.user.type(within(dialog).getByLabelText("Instance ID"), "INST-901");
    await app.user.type(within(dialog).getByLabelText("API token"), "tok-secret-901");
    await app.user.click(within(dialog).getByRole("button", { name: "Create bridge" }));

    expect(await screen.findByText(/Save the webhook credentials of WhatsApp Vendas Sul now/)).toBeDefined();
    expect(screen.getByText(/^whsec_brg_/)).toBeDefined();
    expect(screen.getByText(/\?token=whsec_brg_/)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));
    absent(screen.queryByText(/Save the webhook credentials/));

    // Test, rotate, turn off and on, and revoke the new bridge.
    const row = await group(app, "WhatsApp Vendas Sul");
    await app.user.click(within(row).getByRole("button", { name: "Test connection" }));
    expect(await within(row).findByText(/Connected to WhatsApp Vendas Sul/)).toBeDefined();

    await app.user.click(within(row).getByRole("button", { name: "More for WhatsApp Vendas Sul" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Rotate secret" }));
    const rotateDialog = await screen.findByRole("alertdialog");
    await app.user.click(within(rotateDialog).getByRole("button", { name: "Rotate secret" }));
    expect(await screen.findByText(/Save the webhook credentials/)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    const on = within(row).getByRole("switch", { name: "On" });
    await app.user.click(on);
    expect(await within(row).findByText("Turned off: customer messages don't arrive")).toBeDefined();
    await app.user.click(on);
    expect(await within(row).findByText("Receives messages; no sector answers them yet")).toBeDefined();

    const auto = within(row).getByRole("switch", { name: "Answers on its own" });
    await app.user.click(auto);
    await waitFor(() => expect(auto.getAttribute("aria-checked")).toBe("true"));
    expect(app.server.calls.findLast((c) => c.method === "updateDeskBridge")?.params.autoReplyEnabled).toBe(
      true,
    );

    await app.user.click(within(row).getByRole("button", { name: "More for WhatsApp Vendas Sul" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Revoke bridge" }));
    const revokeDialog = await screen.findByRole("alertdialog");
    await app.user.click(within(revokeDialog).getByRole("button", { name: "Revoke bridge" }));
    await waitFor(() => absent(screen.queryByText("WhatsApp Vendas Sul")));
  });

  test("email bridge shows Data sources link when no IMAP mailbox exists, and selects one when connected", async () => {
    const server = newServer();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    await screen.findByRole("region", { name: "Desk bridges" });

    await app.user.click(screen.getByRole("button", { name: "Connect a bridge" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await app.user.click(within(dialog).getByRole("button", { name: /^Email/ }));
    expect(await screen.findByRole("link", { name: "Connect one in Data sources" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => absent(screen.queryByRole("dialog")));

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

    await app.user.click(screen.getByRole("button", { name: "Connect a bridge" }));
    const dialog2 = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await app.user.click(within(dialog2).getByRole("button", { name: /^Email/ }));
    const combo = await screen.findByRole("combobox", { name: "IMAP mailbox" });
    await chooseOption(app, combo, "Suporte Birchwood · suporte@birchwood.example");
    const form = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await app.user.type(within(form).getByLabelText("Bridge name"), "E-mail Suporte");
    await app.user.click(within(form).getByRole("button", { name: "Create bridge" }));
    expect(await screen.findByText("E-mail Suporte")).toBeDefined();
  });

  test("requires Meta App Secret on create, destination switch, and secret rotation", async () => {
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas" });
    await screen.findByRole("region", { name: "Desk bridges" });

    // Create WhatsApp Cloud API bridge: disabled until 16+ char Meta App Secret is entered.
    await app.user.click(screen.getByRole("button", { name: "Connect a bridge" }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Connect a bridge" })).getByRole("button", {
        name: /^WhatsApp/,
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await chooseOption(
      app,
      await within(dialog).findByRole("combobox", { name: "Provider" }),
      "WhatsApp Cloud API",
    );
    await app.user.type(within(dialog).getByLabelText("Bridge name"), "WhatsApp Cloud Oficial");
    await app.user.type(within(dialog).getByLabelText("Phone number ID"), "555123456789");
    await app.user.type(within(dialog).getByLabelText("API token"), "meta-access-token-1");
    const createBtn = within(dialog).getByRole("button", { name: "Create bridge" });
    expect(createBtn.hasAttribute("disabled")).toBe(true);

    const secretInput = within(dialog).getByLabelText("Meta App Secret");
    await app.user.type(secretInput, "too-short");
    expect(within(dialog).getByText("Use at least 16 characters.")).toBeDefined();
    expect(createBtn.hasAttribute("disabled")).toBe(true);

    await app.user.clear(secretInput);
    await app.user.type(secretInput, "meta-app-secret-0123456789abcdef");
    expect(createBtn.hasAttribute("disabled")).toBe(false);
    await app.user.click(createBtn);

    expect(await screen.findByText(/Save the webhook credentials/)).toBeDefined();
    expect(screen.getByText("meta-app-secret-0123456789abcdef")).toBeDefined();
    const createCall = app.server.calls.find((c) => c.method === "createDeskBridge");
    expect(createCall?.params.webhookSecret).toBe("meta-app-secret-0123456789abcdef");
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    // Rotate verify token only (leaving Meta App Secret blank) preserves saved signing secret.
    const row = await group(app, "WhatsApp Cloud Oficial");
    const rotate = async () => {
      await app.user.click(within(row).getByRole("button", { name: "More for WhatsApp Cloud Oficial" }));
      await app.user.click(await screen.findByRole("menuitem", { name: "Rotate secret" }));
      return screen.findByRole("dialog", { name: /Rotate secret for WhatsApp Cloud Oficial/ });
    };
    const verifyOnlyDialog = await rotate();
    const verifyOnlySubmit = within(verifyOnlyDialog).getByRole("button", { name: "Rotate secret" });
    expect(verifyOnlySubmit.hasAttribute("disabled")).toBe(false);
    await app.user.type(
      within(verifyOnlyDialog).getByLabelText("Verify token (optional)"),
      "meta-verify-only-0123456789abcdef",
    );
    await app.user.click(verifyOnlySubmit);

    expect(await screen.findByText("meta-verify-only-0123456789abcdef")).toBeDefined();
    absent(screen.queryByText("Webhook secret"));
    const verifyOnlyCall = app.server.calls.findLast((c) => c.method === "rotateDeskBridgeSecret");
    expect(verifyOnlyCall?.params.webhookSecret).toBeUndefined();
    expect(verifyOnlyCall?.params.verifyToken).toBe("meta-verify-only-0123456789abcdef");
    const createdBridge = app.server.desk.bridges.find((b) => b.label === "WhatsApp Cloud Oficial");
    expect(app.server.desk.secretsByBridge.get(createdBridge?.id ?? "")?.webhookSecret).toBe(
      "meta-app-secret-0123456789abcdef",
    );
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    // Rotate secret on Meta bridge with explicit New Meta App Secret updates signing secret.
    const rotateDialog = await rotate();
    const rotateSubmit = within(rotateDialog).getByRole("button", { name: "Rotate secret" });
    await app.user.type(within(rotateDialog).getByLabelText("New Meta App Secret (optional)"), "short");
    expect(rotateSubmit.hasAttribute("disabled")).toBe(true);
    await app.user.clear(within(rotateDialog).getByLabelText("New Meta App Secret (optional)"));
    await app.user.type(
      within(rotateDialog).getByLabelText("New Meta App Secret (optional)"),
      "meta-rotated-secret-abcdef0123456",
    );
    expect(rotateSubmit.hasAttribute("disabled")).toBe(false);
    await app.user.click(rotateSubmit);

    expect(await screen.findByText("meta-rotated-secret-abcdef0123456")).toBeDefined();
    const rotCall = app.server.calls.findLast((c) => c.method === "rotateDeskBridgeSecret");
    expect(rotCall?.params.webhookSecret).toBe("meta-rotated-secret-abcdef0123456");
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    // Destination switch on Meta bridge requires BOTH new API token and new Meta App Secret.
    await app.user.click(within(row).getByRole("link", { name: /^Connection/ }));
    const editDialog = await screen.findByRole("dialog", { name: "Connection" });
    const saveBtn = within(editDialog).getByRole("button", { name: "Save bridge" });
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
    const refInput = within(editDialog).getByLabelText("Phone number ID");
    await app.user.clear(refInput);
    await app.user.type(refInput, "555987654321");
    expect(
      within(editDialog).getByText(/Changing the bridge destination requires new credentials/),
    ).toBeDefined();
    expect(saveBtn.hasAttribute("disabled")).toBe(true);

    await app.user.type(within(editDialog).getByLabelText("API token"), "meta-access-token-2");
    expect(saveBtn.hasAttribute("disabled")).toBe(true);
    await app.user.type(
      within(editDialog).getByLabelText("Meta App Secret"),
      "meta-destination-secret-9876543210",
    );
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
    await app.user.click(saveBtn);

    expect(await screen.findByText(/Save the webhook credentials/)).toBeDefined();
    expect(screen.getByText("meta-destination-secret-9876543210")).toBeDefined();
  });

  test("destination edits require new API token, support clearing Z-API clientToken, and show rotated secret banner", async () => {
    const server = newServer();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    await screen.findByRole("region", { name: "Desk bridges" });

    // Edit UAZAPI bridge server URL -> requires new API token and shows returned rotated secret banner.
    const uazRow = await group(app, "WhatsApp Comercial");
    await app.user.click(within(uazRow).getByRole("link", { name: /^Connection/ }));
    const editUaz = await screen.findByRole("dialog", { name: "Connection" });
    expect(within(editUaz).getByText("https://vanr.test/api/v1/desk/webhooks/brg_wa_uazapi")).toBeDefined();
    const saveUaz = within(editUaz).getByRole("button", { name: "Save bridge" });
    expect(within(editUaz).getByPlaceholderText("Leave blank to keep the saved token")).toBeDefined();
    expect(saveUaz.hasAttribute("disabled")).toBe(false);

    const urlInput = within(editUaz).getByLabelText("Server URL");
    await app.user.clear(urlInput);
    await app.user.type(urlInput, "https://next.uazapi.example");
    expect(saveUaz.hasAttribute("disabled")).toBe(true);
    expect(
      within(editUaz).getByPlaceholderText("Enter a new API token for the new destination"),
    ).toBeDefined();

    await app.user.type(within(editUaz).getByLabelText("API token"), "uaz-token-next-destination");
    expect(saveUaz.hasAttribute("disabled")).toBe(false);
    await app.user.click(saveUaz);

    expect(await screen.findByText(/Save the webhook credentials/)).toBeDefined();
    expect(screen.getByText(/^whsec_brg_wa_uazapi_v/)).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Done, hide secrets" }));

    expect(await screen.findByRole("group", { name: "WhatsApp Comercial" })).toBeDefined();
    await app.user.click(screen.getByRole("link", { name: "All bridges" }));

    await app.user.click(await screen.findByRole("button", { name: "Connect a bridge" }));
    await app.user.click(
      within(await screen.findByRole("dialog", { name: "Connect a bridge" })).getByRole("button", {
        name: /^WhatsApp/,
      }),
    );
    const createZ = await screen.findByRole("dialog", { name: "Connect a bridge" });
    await chooseOption(app, await within(createZ).findByRole("combobox", { name: "Provider" }), "Z-API");
    await app.user.type(within(createZ).getByLabelText("Bridge name"), "Z-API Norte");
    await app.user.type(within(createZ).getByLabelText("Server URL"), "https://api.z-api.example");
    await app.user.type(within(createZ).getByLabelText("Instance ID"), "INST-A");
    await app.user.type(within(createZ).getByLabelText("API token"), "zapi-tok-1");
    await app.user.type(within(createZ).getByLabelText("Client token (optional)"), "zapi-ctok-1");
    await app.user.click(within(createZ).getByRole("button", { name: "Create bridge" }));
    await app.user.click(await screen.findByRole("button", { name: "Done, hide secrets" }));

    const zRow = await group(app, "Z-API Norte");
    await app.user.click(within(zRow).getByRole("link", { name: /^Connection/ }));
    const editZ = await screen.findByRole("dialog", { name: "Connection" });
    const instInput = within(editZ).getByLabelText("Instance ID");
    await app.user.clear(instInput);
    await app.user.type(instInput, "INST-B");
    await app.user.type(within(editZ).getByLabelText("API token"), "zapi-tok-2");
    const saveZ = within(editZ).getByRole("button", { name: "Save bridge" });
    expect(saveZ.hasAttribute("disabled")).toBe(true);
    await app.user.click(within(editZ).getByRole("checkbox", { name: "Remove saved client token" }));
    expect(saveZ.hasAttribute("disabled")).toBe(false);
    await app.user.click(saveZ);

    expect(await screen.findByText(/Save the webhook credentials/)).toBeDefined();
    const updateCalls = app.server.calls.filter((c) => c.method === "updateDeskBridge");
    expect(updateCalls.at(-1)?.params.clientToken).toBe("");
    const zBridge = server.desk.bridges.find((b) => b.label === "Z-API Norte");
    expect(zBridge && server.desk.secretsByBridge.get(zBridge.id)?.clientToken).toBeUndefined();
  });

  test("awaits clipboard write and shows localized error toast on failure", async () => {
    const origClipboard = navigator.clipboard;
    try {
      const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas" });
      const row = await group(app, "WhatsApp Comercial");
      const copyWebhook = async () => {
        await app.user.click(within(row).getByRole("button", { name: "More for WhatsApp Comercial" }));
        await app.user.click(await screen.findByRole("menuitem", { name: "Copy webhook address" }));
      };

      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.reject(new Error("denied")) },
        configurable: true,
      });
      await copyWebhook();
      expect(await screen.findByText("Could not copy to clipboard.")).toBeDefined();
      absent(screen.queryByText("Copied to clipboard."));

      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.resolve() },
        configurable: true,
      });
      await copyWebhook();
      expect(await screen.findByText("Copied to clipboard.")).toBeDefined();
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClipboard, configurable: true });
    }
  });

  test("blocks saving an email bridge whose linked IMAP mailbox is absent or inactive", async () => {
    const server = newServer();
    server.connections.mail.push({
      id: "mail_support",
      workspaceId: WS,
      address: "suporte@birchwood.example",
      label: "Suporte Expirado",
      provider: "imap",
      preset: null,
      via: "imap",
      status: "reauth_required",
      agents: [],
      confirmActions: [],
      disabledActions: [],
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const emailRow = await group(app, "Atendimento por e-mail");
    await app.user.click(within(emailRow).getByRole("link", { name: /^Connection/ }));
    const dialog = await screen.findByRole("dialog", { name: "Connection" });
    expect(await within(dialog).findByText("No active IMAP mailbox is connected yet.")).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Save bridge" }).hasAttribute("disabled")).toBe(true);
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => absent(screen.queryByRole("dialog")));

    // Add a different active IMAP account -> stale selection still blocks Save until operator selects active one.
    server.connections.mail.push({
      id: "mail_active_2",
      workspaceId: WS,
      address: "novo@birchwood.example",
      label: "Suporte Ativo",
      provider: "imap",
      preset: null,
      via: "imap",
      status: "active",
      agents: [],
      confirmActions: [],
      disabledActions: [],
    });
    await app.user.click(within(emailRow).getByRole("link", { name: /^Connection/ }));
    const dialog2 = await screen.findByRole("dialog", { name: "Connection" });
    expect(
      await within(dialog2).findByText(
        "The previously linked IMAP mailbox is no longer active. Choose an active mailbox to save.",
      ),
    ).toBeDefined();
    const saveBtn = within(dialog2).getByRole("button", { name: "Save bridge" });
    expect(saveBtn.hasAttribute("disabled")).toBe(true);

    await chooseOption(
      app,
      within(dialog2).getByRole("combobox", { name: "IMAP mailbox" }),
      "Suporte Ativo · novo@birchwood.example",
    );
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
  });
});
