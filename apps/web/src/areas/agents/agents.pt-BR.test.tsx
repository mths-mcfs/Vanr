// The Principal Agent's settings, the profile, the lab and the skills in Portuguese.
import { expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { renderApp } from "../../../test/app.tsx";

const BASE = "/workspace/workspace_birchwood";
const languages = ["pt-BR"];

test("o Agente Principal nas configurações, em português", async () => {
  await renderApp({ path: `${BASE}/settings/agent`, signedInAs: "usr_jonas", languages });
  const name = await screen.findByRole("heading", { level: 3, name: "Scout" });
  expect(name.parentElement?.textContent).toContain("Agente Principal");
  const tabs = within(screen.getByRole("tablist", { name: "Seções do agente" })).getAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent)).toContain("Modelo");
});

test("o perfil e o laboratório, em português", async () => {
  const app = await renderApp({ path: `${BASE}/agents/agt_scout`, signedInAs: "usr_jonas", languages });
  await screen.findByRole("heading", { level: 1, name: "Scout" });
  expect(screen.getByRole("tablist", { name: "Seções do agente" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Conversar com Scout" })).toBeDefined();
  await app.user.click(screen.getByRole("tab", { name: "Laboratório" }));
  expect(await screen.findByText("Nenhum caso de teste ainda. Adicione um abaixo.")).toBeDefined();
  expect(screen.getByRole("button", { name: "Rodar os casos" })).toBeDefined();
  await app.user.click(screen.getByRole("tab", { name: "Atividade" }));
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
  expect(screen.getByRole("button", { name: "Baixar SKILL.md" })).toBeDefined();
});

test("memória e ambiente, em português", async () => {
  const app = await renderApp({
    path: `${BASE}/agents/agt_scout?tab=memory`,
    signedInAs: "usr_iris",
    languages,
  });
  expect(await screen.findByRole("tab", { name: "Registradas (2)" })).toBeDefined();
  expect(screen.getByRole("tab", { name: "Guardadas (1)" })).toBeDefined();
  await app.user.click(screen.getByRole("tab", { name: "Ambiente" }));
  expect(await screen.findByText("Trabalha em Studio Mac, que está conectado.")).toBeDefined();
  expect(screen.getByText("Ninguém está conduzindo o navegador do agente.")).toBeDefined();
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
  await screen.findByRole("heading", { level: 1, name: "Scout" });
  const month = screen.getByRole("region", { name: "Este mês" });
  expect(month.textContent?.replace(/\s/g, " ")).toContain("US$ 5,00");
  // O teto próprio do agente aparece quando configurado, junto com o link para os setores.
  expect(month.textContent?.replace(/\s/g, " ")).toContain("US$ 50,00");
  expect(within(month).getByRole("link", { name: "Abrir setores" }).getAttribute("href")).toBe(
    `${BASE}/sectors`,
  );
});
