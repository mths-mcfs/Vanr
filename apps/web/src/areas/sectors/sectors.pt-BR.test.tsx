import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";

describe("os setores em português", () => {
  test("a lista e o formulário de um setor novo falam a língua da pessoa", async () => {
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({
      path: `/workspace/${WORKSPACE}/sectors`,
      signedInAs: "usr_ana",
      server,
      languages: ["pt-BR"],
    });
    const live = await screen.findByRole("list", { name: "Setores" });
    expect(within(within(live).getByRole("link", { name: /Support/ })).getByText("pausado")).toBeDefined();
    expect(screen.getByRole("list", { name: "Arquivados" })).toBeDefined();

    await app.user.click(screen.getByRole("button", { name: "Novo setor" }));
    const form = within(await screen.findByRole("group", { name: "Novo setor" }));
    expect(form.getByRole("button", { name: "Criar setor" })).toBeDefined();
    expect(await screen.findByRole("link", { name: /^Falar com / })).toBeDefined();
  });

  test("a página do setor fala a língua da pessoa", async () => {
    const server = newServer();
    new FakeSectors(server);
    await renderApp({
      path: `/workspace/${WORKSPACE}/sectors/sec_print`,
      signedInAs: "usr_ana",
      server,
      languages: ["pt-BR"],
    });
    expect(await screen.findByRole("switch", { name: "Em operação" })).toBeDefined();
    const budget = await screen.findByRole("link", { name: /Orçamento de novembro/ });
    expect(within(budget).getByText("de US$ 200")).toBeDefined();
    const refunds = await screen.findByRole("link", { name: /Refund requests/ });
    expect(await within(refunds).findByText("espera você")).toBeDefined();
    expect(screen.getByText("Política oficial")).toBeDefined();
  });
});
