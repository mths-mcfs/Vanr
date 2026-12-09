import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors } from "../sectors/fake-sectors.test.ts";

const LIST = "/workspace/workspace_birchwood/debates";
const PT = ["pt-BR"] as const;

describe("the debates, in Portuguese", () => {
  test("the groups and the states", async () => {
    await renderApp({ path: LIST, signedInAs: "usr_ana", languages: PT });
    const running = within(await screen.findByRole("list", { name: "Em andamento" }));
    expect(running.getByText("Sua vez")).toBeDefined();
    expect(running.getByText("Discutindo")).toBeDefined();
    expect(running.getByText("Parado")).toBeDefined();
    const concluded = within(screen.getByRole("list", { name: "Concluídos" }));
    expect(concluded.getByText("Veredito aceito")).toBeDefined();
  });

  test("the numbers, with the cost for who sees spend", async () => {
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", languages: PT });
    await app.user.click(
      await screen.findByRole("link", { name: "Como foram os debates nos últimos 90 dias" }),
    );
    expect(await screen.findByText("Custo médio por debate")).toBeDefined();
    expect(screen.getByText("US$ 0,0123")).toBeDefined();
  });

  test("starting one: the speaking order, the ceiling of calls and the cap", async () => {
    const server = newServer();
    new FakeSectors(server);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", languages: PT, server });
    await app.user.click(await screen.findByRole("button", { name: "Começar um debate" }));
    const form = within(await screen.findByRole("form", { name: "Começar um debate" }));
    expect(form.getByText("Escolha um setor para ver quanto isso pode custar.")).toBeDefined();
    expect(form.getByRole("heading", { name: "Setores à mesa" })).toBeDefined();
    await app.user.click(await form.findByRole("switch", { name: "Print" }));
    expect(form.getByRole("switch", { name: "1. Print" })).toBeDefined();
    await app.user.click(form.getByRole("switch", { name: "Ana Beatriz Souza (você)" }));
    expect(form.getByRole("switch", { name: "2. Ana Beatriz Souza (você)" })).toBeDefined();
    expect(await form.findByText("No máximo 3 chamadas ao modelo, até US$ 0,1275")).toBeDefined();
    const runs = form.getByRole("link", { name: /^Como funciona/ });
    expect(runs.textContent).toContain("Uma decisão, rodadas padrão");
    await app.user.click(runs);
    await app.user.type(await form.findByRole("textbox", { name: "Teto de gasto (%)" }), "0,05");
    expect(form.getByText("Use um número de 0,1 a 100.")).toBeDefined();
  });

  test("a debate's page: letters while blind, the turn, and the verdict once it ends", async () => {
    const app = await renderApp({ path: `${LIST}/deb_paper`, signedInAs: "usr_ana", languages: PT });
    const grid = within(await screen.findByRole("table"));
    expect(grid.getByRole("rowheader", { name: "Participante A" })).toBeDefined();
    expect(grid.getByText("Northpaper: 2 de 3")).toBeDefined();
    expect(screen.getByText("1 resposta está lacrada até todos desta rodada responderem.")).toBeDefined();
    const turn = within(screen.getByRole("form", { name: "É a sua vez" }));
    expect(turn.getByRole("button", { name: "Pular minha vez" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Concluir agora" })).toBeDefined();
    app.unmount();

    await renderApp({ path: `${LIST}/deb_logo`, signedInAs: "usr_ana", languages: PT });
    const synthesis = within(await screen.findByRole("group", { name: "Síntese" }));
    expect(synthesis.getByText("Use the round mark on the sign.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Transformar 2 passos em tarefas" })).toBeDefined();
    expect(screen.getByText(/^Aceito por Ana Beatriz Souza/)).toBeDefined();
    expect(screen.getByText("US$ 0,0123")).toBeDefined();
    expect(screen.getByText("Parou porque todos concordaram.")).toBeDefined();
  });
});
