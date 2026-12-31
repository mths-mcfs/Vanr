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
    expect(await screen.findByRole("region", { name: "Fila de atendimento" })).toBeDefined();
    expect(await screen.findByText("Nota interna · visível só para o time e o agente")).toBeDefined();
    expect(screen.getByRole("button", { name: "Carregar anteriores" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Tentar novamente" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Sugerir rascunho" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Enviar ao cliente" })).toBeDefined();

    await app.user.click(screen.getByRole("switch", { name: "Nota interna" }));
    expect(screen.getByRole("button", { name: "Salvar nota interna" })).toBeDefined();
    const noteBox = screen.getByRole("textbox", { name: "Nota interna" }) as HTMLTextAreaElement;
    await app.user.type(noteBox, "Nota sigilosa da equipe");
    await app.user.click(screen.getByRole("switch", { name: "Nota interna" }));
    expect((screen.getByRole("textbox", { name: "Responder ao cliente" }) as HTMLTextAreaElement).value).toBe(
      "",
    );
    expect(screen.getByRole("button", { name: "Enviar ao cliente" }).hasAttribute("disabled")).toBe(true);

    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    expect(await screen.findByText("Estado incerto")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Tentar novamente" }) === null).toBe(true);

    await app.user.click(screen.getByRole("link", { name: /Marina Costa/ }));
    await screen.findByText("Marina Costa", { selector: "h2" });
    expect(
      await screen.findByText(
        "Vincule esta ponte a um setor para pedir rascunhos: é o setor que os escreve.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Sugerir rascunho" }).hasAttribute("disabled")).toBe(true);
  });

  test("renderiza Configurações -> Pontes em português com App Secret da Meta e sem menção ao Chatwoot", async () => {
    const app = await renderApp({
      path: `/workspace/${WS}/settings/bridges`,
      signedInAs: "usr_jonas",
      languages: ["pt-BR"],
    });

    const list = await screen.findByRole("region", { name: "Pontes de atendimento" });
    expect(within(list).getByText("WhatsApp Comercial")).toBeDefined();
    expect(screen.getByRole("button", { name: "Conectar uma ponte" })).toBeDefined();
    expect(document.body.textContent?.toLowerCase()).not.toContain("chatwoot");
    expect(
      within(list).getByRole("link", {
        name: /^Facebook Birchwood Labs\s*Desligada: as mensagens dos clientes não chegam/,
      }),
    ).toBeDefined();

    await app.user.click(within(list).getByRole("link", { name: /^Instagram @birchwoodprint/ }));
    const ig = await screen.findByRole("group", { name: "Instagram @birchwoodprint" });
    expect(within(ig).getByRole("button", { name: "Testar conexão" })).toBeDefined();
    expect(within(ig).getByRole("link", { name: /^Como fala/ })).toBeDefined();
    expect(screen.getByRole("link", { name: "Todas as pontes" })).toBeDefined();
    await app.user.click(
      within(ig).getByRole("button", { name: "Mais opções de Instagram @birchwoodprint" }),
    );
    await app.user.click(await screen.findByRole("menuitem", { name: "Girar segredo" }));
    const rotateDialog = await screen.findByRole("dialog", { name: /Girar o segredo de Instagram/ });
    const secretField = within(rotateDialog).getByLabelText("Novo App Secret da Meta (opcional)");
    const rotateBtn = within(rotateDialog).getByRole("button", { name: "Girar segredo" });
    expect(rotateBtn.hasAttribute("disabled")).toBe(false);
    await app.user.type(secretField, "curto");
    expect(rotateBtn.hasAttribute("disabled")).toBe(true);
  });

  test("exibe atalhos operacionais e botão Carregar mais na fila paginada", async () => {
    const server = newServer();
    server.desk.queuePageLimit = 2;
    const app = await renderApp({
      path: `/workspace/${WS}/desk`,
      signedInAs: "usr_ana",
      languages: ["pt-BR"],
      server,
    });

    const queue = await screen.findByRole("region", { name: "Fila de atendimento" });
    await within(queue).findByText("Camila Ferreira");
    expect(within(queue).getByRole("button", { name: "Minhas" })).toBeDefined();
    expect(within(queue).getByRole("button", { name: "Sem responsável" })).toBeDefined();

    const openEl = queue.querySelector('[data-section="open"]') as HTMLElement;
    expect(within(openEl).queryByText("Marina Costa") === null).toBe(true);
    await app.user.click(within(openEl).getByRole("button", { name: "Carregar mais" }));
    expect(await within(openEl).findByText("Marina Costa")).toBeDefined();
    expect(within(openEl).queryByRole("button", { name: "Carregar mais" }) === null).toBe(true);
  });
});
