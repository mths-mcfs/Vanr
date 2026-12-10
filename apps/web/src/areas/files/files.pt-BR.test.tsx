// The files area in Portuguese: the Drive, a file's preview, the trash and the search, by what a person
// reads on screen.
import { describe, expect, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { renderApp } from "../../../test/app.tsx";

const W = "/workspace/workspace_birchwood";
const pt = { signedInAs: "usr_ana", languages: ["pt-BR"] };

describe("arquivos em português", () => {
  test("a lista diz o tipo, a versão e quem mudou cada arquivo", async () => {
    await renderApp({ path: `${W}/files`, ...pt });
    await screen.findByRole("heading", { level: 1, name: "Arquivos" });
    const list = await screen.findByRole("list", { name: "Arquivos" });
    expect(list.textContent).toContain("Documento, versão 2");
    expect(list.textContent).toContain("Ana Beatriz Souza, anteontem");
    expect(screen.getByRole("button", { name: "Enviar arquivos" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Mostrar miniaturas" })).toBeDefined();
  });

  test("a prévia mostra a versão, os dados do arquivo e o histórico", async () => {
    const app = await renderApp({ path: `${W}/files?file=fil_plan`, ...pt });
    const open = await screen.findByRole("dialog", { name: "Release plan" });
    expect(within(open).getByTestId("files-version").textContent).toBe("Versão 2 de 2");
    expect(within(open).getByRole("list", { name: "Sobre este arquivo" }).textContent).toContain(
      "Onde estáSó em Arquivos",
    );
    expect(within(open).getByRole("list", { name: "Histórico" })).toBeDefined();
    await app.user.click(within(open).getByRole("button", { name: "Mais opções deste arquivo" }));
    expect(await screen.findByRole("menuitem", { name: "Mover para a lixeira" })).toBeDefined();
  });

  test("a lixeira conta os dias que faltam e diz quem pode restaurar", async () => {
    await renderApp({ path: `${W}/files?trash=1`, ...pt, signedInAs: "usr_tomas" });
    const trash = await screen.findByRole("list", { name: "Arquivos excluídos" });
    expect(trash.textContent).toContain("Faltam 2 dias");
    expect(screen.getByText(/Só quem criou o arquivo ou um administrador pode restaurá-lo\./)).toBeDefined();
  });

  test("a busca agrupa os resultados por tipo e leva a pergunta ao agente", async () => {
    const app = await renderApp({ path: `${W}/search`, ...pt });
    expect(
      await screen.findByText("Encontre páginas, mensagens, arquivos e linhas que você pode ver."),
    ).toBeDefined();
    await app.user.type(screen.getByRole("searchbox", { name: "Buscar no espaço de trabalho" }), "drying");
    const files = await screen.findByRole("list", { name: "Arquivos" });
    expect(within(files).getByRole("link", { name: /field-notes\.txt/ })).toBeDefined();
    await app.user.type(screen.getByRole("searchbox", { name: "Buscar no espaço de trabalho" }), " zebra");
    expect(await screen.findByText("Nada corresponde a “drying zebra”.")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Perguntar a Scout" }));
    expect(await screen.findByDisplayValue("drying zebra")).toBeDefined();
  });
});
