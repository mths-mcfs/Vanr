// The control center in Portuguese. Assertions on Portuguese text live in a `*.pt-BR.test.tsx` file.
import { expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

const languages = ["pt-BR"];

test("the approvals page, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/approvals",
    signedInAs: "usr_ana",
    languages,
  });
  const post = await screen.findByRole("article", { name: "Postar em #print-queue" });
  expect(within(post).getByText("Scout, pedido há 20 minutos")).toBeDefined();
  expect(within(post).getByText("Decida em até 3 h")).toBeDefined();
  expect(within(post).getByText("Alcance")).toBeDefined();
  expect(within(post).getByText("Age fora do espaço de trabalho")).toBeDefined();
  expect(within(post).getByText("Por que parou")).toBeDefined();
  const mail = screen.getByRole("article", { name: "Email the October invoices" });
  expect(within(mail).getByText("Esperando Jonas Lind decidir.")).toBeDefined();

  await app.user.click(within(post).getByRole("switch", { name: "Permitir sempre por 30 dias" }));
  expect(within(post).getByRole("button", { name: "Recusar" })).toBeDefined();
  await app.user.click(within(post).getByRole("button", { name: "Pode enviar" }));
  expect(await within(post).findByText("Aprovada por Ana Beatriz Souza.")).toBeDefined();
  const receipt = await within(post).findByRole("region", { name: "O que o agente mudou" });
  expect(within(receipt).getByRole("timer").textContent).toBe("Sai em 30 segundos");
  await app.user.click(within(receipt).getByRole("button", { name: "Desfazer" }));
  expect(await within(receipt).findByText("Cancelado por Ana Beatriz Souza. Nada saiu.")).toBeDefined();
  expect(await screen.findByRole("switch", { name: "Postar em #print-queue" })).toBeDefined();
  expect(screen.getByText("Permitido sem pedir, por 30 dias")).toBeDefined();
  // The shell's column has a link with this name too, to the decisions already made.
  expect(within(screen.getByRole("main")).getByRole("link", { name: "Já decididas" })).toBeDefined();
  expect(document.title).toBe("Aprovações | Birchwood Labs | Vanr");
});

test("the proposals page, in Portuguese", async () => {
  await renderApp({ path: "/workspace/workspace_birchwood/proposals", signedInAs: "usr_ana", languages });
  const tone = await screen.findByRole("article", { name: "Answer print questions with the shop's hours" });
  expect(within(tone).getByText("Instruções de Scout, proposta há 2 horas")).toBeDefined();
  expect(within(tone).getByRole("button", { name: "Mudar as instruções" })).toBeDefined();
  expect(within(tone).getByRole("button", { name: "Recusar" })).toBeDefined();
  const stale = screen.getByRole("article", { name: "Mention the new address" });
  expect(within(stale).getByText(/^O contexto do espaço de trabalho, proposta/)).toBeDefined();
  expect(within(stale).getByText("Desatualizada")).toBeDefined();
  expect(document.title).toBe("Propostas | Birchwood Labs | Vanr");
});

test("the connectors section, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/settings/connectors?connector_error=access_denied",
    signedInAs: "usr_jonas",
    languages,
  });
  expect(await screen.findByText("O acesso foi recusado no serviço.")).toBeDefined();
  const offers = await screen.findByRole("list", { name: "Para conectar" });
  await app.user.click(within(offers).getByRole("button", { name: "Conectar Stripe" }));
  const dialog = await screen.findByRole("dialog", { name: "Conectar Stripe" });
  await app.user.type(within(dialog).getByLabelText("Chave"), "sk_1");
  expect(within(dialog).getByText("Uma chave tem no mínimo 8 caracteres.")).toBeDefined();
  await app.user.type(within(dialog).getByLabelText("Chave"), "23456789");
  await app.user.click(within(dialog).getByRole("button", { name: "Conectar com esta chave" }));
  expect(await screen.findByText("Stripe está conectado.")).toBeDefined();
  expect(within(await screen.findByRole("group", { name: "Stripe" })).getByText("Conectado")).toBeDefined();
  expect(within(offers).getByText("Seu próprio servidor MCP")).toBeDefined();
  expect(within(offers).getByRole("button", { name: "Conectar GitHub App" })).toBeDefined();
});

test("the data sources section, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/settings/data-sources?mail_error=denied",
    signedInAs: "usr_jonas",
    languages,
  });
  expect(await screen.findByText("O provedor não liberou o acesso à caixa.")).toBeDefined();
  const offers = await screen.findByRole("list", { name: "Para conectar" });
  expect(within(offers).getByRole("button", { name: "Conectar Caixa de e-mail" })).toBeDefined();
  await app.user.click(within(offers).getByRole("button", { name: "Conectar Banco Postgres" }));
  const form = await screen.findByRole("form", { name: "Conectar banco de dados" });
  expect(within(form).getByRole("combobox", { name: "Criptografia" }).textContent).toBe("Criptografado");
  await app.user.click(within(form).getByRole("radio", { name: /Campos separados/ }));
  const port = within(form).getByLabelText(/^Porta/);
  await app.user.clear(port);
  await app.user.type(port, "70000");
  expect(within(form).getByText("Uma porta é um número inteiro de 1 a 65535.")).toBeDefined();
  await app.user.clear(port);
  await app.user.type(port, "5432");
  await app.user.type(within(form).getByRole("textbox", { name: /^Host/ }), "db.birchwood.example");
  await app.user.type(within(form).getByLabelText(/^Banco$/), "loja");
  await app.user.type(within(form).getByLabelText(/^Usuário/), "leitor");
  await app.user.type(within(form).getByLabelText(/^Senha/), "senha-1");
  await app.user.click(within(form).getByRole("button", { name: "Conectar" }));
  expect(await screen.findByText("loja @ db.birchwood.example está conectado.")).toBeDefined();
  const loja = await screen.findByRole("group", { name: "loja @ db.birchwood.example" });
  expect(within(loja).getByText("Supabase: leitor em db.birchwood.example, banco loja")).toBeDefined();
  expect(within(loja).getByText("Salva, nunca mostrada")).toBeDefined();
});

test("the access section, in Portuguese", async () => {
  await renderApp({
    path: "/workspace/workspace_birchwood/settings/access",
    signedInAs: "usr_jonas",
    languages,
  });
  const agent = await screen.findByRole("group", { name: "Scout" });
  expect(
    within(agent).getByText("Agente principal. Até onde ele vai em cada conexão do workspace."),
  ).toBeDefined();
  const level = await within(agent).findByRole("combobox", { name: "O que Scout pode fazer em Team Linear" });
  expect(level.textContent).toBe("Nada");
  expect(within(agent).getByRole("switch", { name: "Tudo" })).toBeDefined();
  expect(
    await screen.findByText("Nenhum setor ainda. Cada setor recebe o que pode usar na própria página."),
  ).toBeDefined();
});

test("the usage section, in Portuguese", async () => {
  const server = newServer();
  server.usage.push(
    { workspaceId: "workspace_birchwood", agentId: "agt_scout", kind: "model", calls: 1, costUsd: 12.5 },
    { workspaceId: "workspace_birchwood", agentId: null, kind: "embedding", calls: 4, costUsd: 0.5 },
  );
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/settings/usage",
    signedInAs: "usr_jonas",
    server,
    languages,
  });
  const month = await screen.findByRole("list", { name: "Este mês" });
  expect(await within(month).findByText("de US$ 60,00")).toBeDefined();
  expect(within(month).getByText(/^Orçamento de /)).toBeDefined();
  const scout = within(await screen.findByRole("list", { name: "Gasto neste mês" })).getByRole("listitem");
  expect(scout.textContent).toMatch(/de US\$\s20,00, o padrão/);
  const kinds = await screen.findByRole("list", { name: "Para onde foi" });
  expect(within(kinds).getByText("4 chamadas, não conta no orçamento")).toBeDefined();
  expect(screen.getByRole("combobox", { name: "Período" }).textContent).toBe("Este mês");
  const form = screen.getByRole("form", { name: "Orçamento padrão" });
  const field = within(form).getByLabelText(/^Por mês/);
  await app.user.clear(field);
  await app.user.type(field, "12.50");
  expect(within(form).getByText("Um valor de 0 a US$ 100.000,00, como 12,50.")).toBeDefined();
  await app.user.clear(field);
  await app.user.type(field, "12,50");
  await app.user.click(within(form).getByRole("button", { name: "Salvar padrão" }));
  expect(await screen.findByText("O orçamento padrão agora é US$ 12,50 por mês.")).toBeDefined();
});
