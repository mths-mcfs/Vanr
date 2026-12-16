// The Principal Agent's place, its views, the skills and the runners in Portuguese.
import { expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";

const BASE = "/workspace/workspace_birchwood";
const languages = ["pt-BR"];

test("o Agente Principal nas configurações, em português", async () => {
  await renderApp({ path: `${BASE}/settings/agent`, signedInAs: "usr_jonas", languages });
  const name = await screen.findByRole("heading", { level: 3, name: "Scout" });
  expect(name.closest("a")?.textContent).toContain(
    "Agente principal. Conversa com você, monta os setores e despacha o trabalho.",
  );
  expect(screen.getByRole("link", { name: /^Modelo/ }).textContent).toContain("Claude Haiku 5.5");
  expect(
    await screen.findByRole("switch", { name: "Rodar comandos e gravar arquivos na máquina dele" }),
  ).toBeDefined();
  expect(screen.getByText("Scout pode, sem pedir sua decisão")).toBeDefined();
  expect(screen.getByRole("link", { name: /^Onde o trabalho roda/ }).textContent).toContain("Studio Mac");
});

test("a página do agente, o laboratório e a atividade, em português", async () => {
  const app = await renderApp({ path: `${BASE}/agents/agt_scout`, signedInAs: "usr_jonas", languages });
  await screen.findByRole("heading", { level: 1, name: "Scout" });
  await app.user.click(screen.getByRole("link", { name: /^Laboratório/ }));
  expect(await screen.findByText("Nenhum caso de teste ainda. Adicione um abaixo.")).toBeDefined();
  expect(screen.getByRole("button", { name: "Rodar os casos" })).toBeDefined();
  await app.user.click(screen.getByRole("link", { name: "Voltar para Scout" }));
  await app.user.click(await screen.findByRole("link", { name: /^Atividade/ }));
  const runs = await screen.findByRole("list", { name: "Atividade" });
  expect(within(runs).getAllByRole("listitem")[0]?.textContent).toContain("Concluída");
  expect(within(runs).getByRole("button", { name: "Salvar como skill" })).toBeDefined();
});

test("as skills, em português", async () => {
  const app = await renderApp({ path: `${BASE}/skills`, signedInAs: "usr_jonas", languages });
  const list = await screen.findByRole("list", { name: "Skills" });
  expect(within(list).getByRole("switch", { name: "Release notes" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Adicionar uma skill" })).toBeDefined();
  await app.user.click(within(list).getByRole("link", { name: "Invoice check" }));
  expect(await screen.findByText("De onde veio")).toBeDefined();
  expect(screen.getByRole("button", { name: "Mais ações" })).toBeDefined();
});

test("memória, ambiente e navegador, em português", async () => {
  const app = await renderApp({
    path: `${BASE}/agents/agt_scout?view=memory`,
    signedInAs: "usr_iris",
    languages,
  });
  expect(await screen.findByRole("list", { name: "Registradas (2)" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Mostrar 1 nota guardada" })).toBeDefined();
  await app.user.click(screen.getByRole("link", { name: "Voltar para Scout" }));
  await app.user.click(await screen.findByRole("link", { name: /^Onde o trabalho roda/ }));
  expect(await screen.findByText("Trabalha em Studio Mac, que está conectado.")).toBeDefined();
  await app.user.click(screen.getByRole("link", { name: "Voltar para Scout" }));
  await app.user.click(await screen.findByRole("link", { name: /^Navegador/ }));
  expect(await screen.findByText("Ninguém está conduzindo o navegador do agente.")).toBeDefined();
});

test("runners e pareamento, em português", async () => {
  await renderApp({ path: `${BASE}/settings/runners`, signedInAs: "usr_iris", languages });
  const list = await screen.findByRole("list", { name: "Runners" });
  expect(list.textContent).toContain("Conectado");
  expect(screen.getByRole("button", { name: "Conectar uma máquina" })).toBeDefined();
});

test("o pareamento por código, em português", async () => {
  await renderApp({ path: "/connect?code=BIRCH7", signedInAs: "usr_jonas", languages });
  await screen.findByRole("heading", { name: "Parear Garage laptop?" });
  expect(screen.getByText("O código expira em 9 minutos.")).toBeDefined();
  expect(screen.getByRole("button", { name: "Parear" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Recusar" })).toBeDefined();
});

test("o dinheiro do mês no formato do português", async () => {
  // Spend only comes to whoever may view usage: an admin here.
  await renderApp({ path: `${BASE}/agents/agt_scout`, signedInAs: "usr_jonas", languages });
  const meter = await screen.findByRole("meter", { name: /^Orçamento de / });
  expect(meter.getAttribute("aria-valuetext")?.replace(/\s/g, " ")).toBe("US$ 5 de US$ 50");
  // O orçamento é dos setores: a linha leva até eles.
  const row = meter.closest("a");
  expect(row?.textContent?.replace(/\s/g, " ")).toContain("de US$ 50");
  expect(row?.getAttribute("href")).toBe(`${BASE}/sectors`);
});

test("provedores de IA e credenciais nas configurações, em português", async () => {
  const server = newServer();
  const app = await renderApp({
    path: `${BASE}/settings/providers`,
    signedInAs: "usr_jonas",
    languages,
    server,
  });
  expect(await screen.findByText("Nenhum provedor configurado")).toBeDefined();

  await app.user.click(screen.getByRole("button", { name: "Adicionar provedor" }));
  const dialog = await screen.findByRole("dialog", { name: "Adicionar provedor" });
  await chooseOption(
    app,
    within(dialog).getByRole("combobox", { name: /Provedor/ }),
    "Customizado OpenAI-compatible",
  );
  await app.user.type(within(dialog).getByLabelText("Rótulo"), "Ollama Local");
  await app.user.type(within(dialog).getByLabelText(/URL base/), "http://localhost:11434/v1");
  await app.user.type(within(dialog).getByLabelText(/ID do modelo/), "llama3.2");
  await app.user.click(within(dialog).getByRole("button", { name: "Adicionar provedor" }));

  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  const list = await screen.findByRole("list", { name: "Credenciais ativas" });
  expect(list.textContent).toContain("Ollama Local");
  expect(list.textContent).toContain("Sem chave");
  expect(list.textContent).toContain("1 modelo");

  await app.user.click(within(list).getByRole("button", { name: "Definir como primária" }));
  expect(await screen.findByText("Ollama Local agora é a credencial primária do espaço")).toBeDefined();
  expect(within(list).getByText("Primária")).toBeDefined();
});

test("membro comum vê seção de provedores bloqueada em português", async () => {
  const app = await renderApp({ path: `${BASE}/settings/providers`, signedInAs: "usr_iris", languages });
  expect(await screen.findByText("Esta seção é para admins")).toBeDefined();
  expect(app.server.calls.some((call) => call.method === "listCredentials")).toBe(false);
});
