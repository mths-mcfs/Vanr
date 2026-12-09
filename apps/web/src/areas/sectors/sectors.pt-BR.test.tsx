import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";

describe("os setores em português", () => {
  test("o hub e o botão de parada falam a língua da pessoa", async () => {
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({
      path: `/workspace/${WORKSPACE}/sectors`,
      signedInAs: "usr_ana",
      server,
      languages: ["pt-BR"],
    });
    const support = within(await screen.findByRole("article", { name: "Support" }));
    expect(support.getByText("Sem teto mensal")).toBeDefined();
    expect(support.getAllByText("Pausado").length).toBeGreaterThan(0);
    const print = within(screen.getByRole("article", { name: "Print" }));
    expect(print.getByText("US$ 200,00 por mês")).toBeDefined();

    await app.user.click(print.getByRole("link"));
    expect(await screen.findByRole("switch", { name: "Em operação" })).toBeDefined();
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
