import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const WS = "workspace_birchwood";

describe("Atendimento (pt-BR)", () => {
  test("renderiza a fila, a linha do tempo com nota interna e o compositor em português", async () => {
    const server = newServer();
    server.desk.pageLimit = 5;
    const app = await renderApp({
      path: `/workspace/${WS}/desk/conv_wa_1`,
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
      server,
    });

    expect(await screen.findByRole("heading", { level: 1, name: "Atendimento" })).toBeDefined();
    expect(await screen.findByText("Nota interna · visível só para o time e agentes")).toBeDefined();
    expect(screen.getByRole("button", { name: "Carregar anteriores" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Tentar novamente" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Sugerir rascunho" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Enviar ao cliente" })).toBeDefined();

    await app.user.click(screen.getByRole("tab", { name: "Nota interna" }));
    expect(screen.getByRole("button", { name: "Salvar nota interna" })).toBeDefined();

    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    expect(await screen.findByText("Estado incerto")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Tentar novamente" })).toBeNull();
  });

  test("renderiza Configurações -> Pontes em português sem menção ao Chatwoot", async () => {
    await renderApp({
      path: `/workspace/${WS}/settings/bridges`,
      signedInAs: "usr_jonas",
      languages: ["pt-BR"],
    });

    expect(await screen.findByRole("heading", { level: 2, name: "Pontes" })).toBeDefined();
    const list = await screen.findByRole("list", { name: "Pontes de atendimento" });
    expect(within(list).getByText("WhatsApp Comercial")).toBeDefined();
    expect(screen.getByRole("button", { name: "Nova ponte" })).toBeDefined();
    expect(within(list).getAllByRole("button", { name: "Testar conexão" }).length).toBeGreaterThan(0);
    expect(within(list).getAllByRole("button", { name: "Girar segredo" }).length).toBeGreaterThan(0);
    expect(within(list).getAllByRole("button", { name: "Revogar ponte" }).length).toBeGreaterThan(0);
    expect(document.body.textContent?.toLowerCase()).not.toContain("chatwoot");
  });
});
