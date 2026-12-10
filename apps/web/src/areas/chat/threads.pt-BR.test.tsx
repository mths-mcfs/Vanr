// Threads in Portuguese: the panel beside the channel, the list, and the Principal Agent's place.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const WS = "workspace_birchwood";

describe("threads em português", () => {
  test("o painel e a lista", async () => {
    const server = newServer();
    server.state.messages.push({
      id: "msg_root",
      actions: [],
      agentMentionIds: [],
      author: { type: "person", id: "usr_jonas" },
      body: "Qual papel para os cartões?",
      channelId: "ch_general",
      clientId: null,
      createdAt: "2026-11-14T11:00:00.000Z",
      editedAt: null,
      memories: [],
      meta: {},
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: null,
      usage: null,
    });
    server.chat.thread("msg_root", "usr_jonas", { title: "Papel dos cartões" });
    const options = { server, signedInAs: "usr_ana", languages: ["pt-BR"] } as const;
    const app = await renderApp({ path: `/workspace/${WS}/channel/ch_general?thread=msg_root`, ...options });
    const panel = await screen.findByRole("region", { name: "Conversa" });
    expect(await within(panel).findByText("Ainda sem respostas.")).toBeDefined();
    expect(within(panel).getByRole("button", { name: "Acompanhar" })).toBeDefined();
    expect(within(panel).getByRole("textbox", { name: "Responda na conversa" })).toBeDefined();
    app.unmount();

    const app2 = await renderApp({ path: `/workspace/${WS}/threads`, ...options });
    const today = await screen.findByRole("list", { name: "Hoje" });
    expect(within(today).getByRole("link", { name: /^Papel dos cartões/ })).toBeDefined();
    expect(within(today).getByText("#general")).toBeDefined();
    await app2.user.click(screen.getByRole("button", { name: "Quais conversas: Todas as conversas" }));
    expect(await screen.findByRole("menuitemradio", { name: "Com agente em ação" })).toBeDefined();
    expect(screen.getByRole("menuitemcheckbox", { name: "Esperando por mim" })).toBeDefined();
  });

  test("o lugar do Agente Principal", async () => {
    const app = await renderApp({
      path: `/workspace/${WS}/agent`,
      server: newServer(),
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
    });
    const starters = await screen.findByRole("list", { name: "Mensagens para começar" });
    expect(
      within(starters).getByRole("button", { name: "Resuma o que cada setor fez nesta semana" }),
    ).toBeDefined();
    const sidebar = screen.getByRole("complementary", { name: "Barra do espaço de trabalho" });
    expect(
      await within(sidebar).findByText("Nenhuma thread ainda. Comece uma com o + lá em cima."),
    ).toBeDefined();
    await app.user.type(
      screen.getByRole("textbox", { name: "Comece uma thread nova" }),
      "Montar o suporte{Enter}",
    );
    expect(await screen.findByRole("textbox", { name: "Responda na conversa" })).toBeDefined();
    expect(
      await within(sidebar).findByRole("list", { name: "Threads com o Agente Principal" }),
    ).toBeDefined();
  });
});
