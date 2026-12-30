import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const W = "/workspace/workspace_birchwood";
const pt = { signedInAs: "usr_ana", languages: ["pt-BR"] };

describe("bases em português", () => {
  test("a lista conta as linhas de cada base", async () => {
    await renderApp({ path: `${W}/bases`, ...pt });
    const list = await screen.findByRole("list", { name: "Bases" });
    expect(list.textContent).toContain("2 linhas");
    expect(list.textContent).toContain("1 linha");
    expect(screen.getByRole("button", { name: "Nova base" })).toBeDefined();
  });

  test("criar uma base envia titleName Nome e exibe coluna e célula com Nome", async () => {
    const server = newServer();
    server.bases.bases = [];
    const app = await renderApp({ path: `${W}/bases`, ...pt, server });
    await app.user.click((await screen.findAllByRole("button", { name: "Nova base" }))[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Nova base" });
    await app.user.type(within(dialog).getByRole("textbox", { name: /Nome/ }), "Fornecedores");
    await app.user.click(within(dialog).getByRole("button", { name: "Criar base" }));
    await screen.findByRole("button", { name: "Renomear Fornecedores" });
    const createCall = server.calls.find((call) => call.method === "createBase");
    expect(createCall?.params.titleName).toBe("Nome");
    await app.user.click(screen.getByRole("button", { name: "Nova linha" }));
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(within(grid).getAllByRole("columnheader")[0]?.textContent).toBe("Nome");
    expect(await within(grid).findByRole("textbox", { name: "Nome de Sem título" })).toBeDefined();
  });

  test("a grade nomeia cada célula e o diálogo de propriedade oferece relação e rollup", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const app = await renderApp({ path: `${W}/bases/${tasks?.id}`, ...pt, server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(within(grid).getByRole("combobox", { name: "Status de Wash" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Nova propriedade" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova propriedade" });
    const type = within(dialog).getByRole("combobox", { name: "Tipo" });
    expect(within(type).getByRole("option", { name: "Relação" })).toBeDefined();
    await app.user.selectOptions(type, "Rollup");
    expect(within(dialog).getByText(/Um rollup trabalha sobre uma relação/)).toBeDefined();
  });
});

describe("números em português", () => {
  test("a célula de número em edição usa vírgula, como a leitura", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    if (wash) wash.props.hours = 3.5;
    await renderApp({ path: `${W}/bases/${tasks?.id}`, ...pt, server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect((within(grid).getByRole("textbox", { name: "Hours de Wash" }) as HTMLInputElement).value).toBe(
      "3,5",
    );
  });
});

describe("guarda de alterações não salvas em português", () => {
  test("Fechar exibe o diálogo com três ações e Abrir como página salva antes de navegar", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const wash = tasks?.rows[0];
    const app = await renderApp({ path: `${W}/bases/${tasks?.id}?row=${wash?.id}`, ...pt, server });
    const panel = await screen.findByRole("dialog", { name: "Linha" });
    const body = (await within(panel).findByRole("textbox", {
      name: "Texto da página",
    })) as HTMLTextAreaElement;
    await app.user.type(body, "Anotação pendente");
    await app.user.click(within(panel).getByRole("button", { name: "Fechar" }));
    const dialog = await screen.findByRole("dialog", { name: "Salvar as alterações?" });
    expect(within(dialog).getByRole("button", { name: "Salvar e continuar" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Descartar alterações" })).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Continuar editando" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Salvar as alterações?" }) === null).toBe(true),
    );
    expect(body.value).toBe("Anotação pendente");
    await app.user.click(within(panel).getByRole("link", { name: /Abrir como página/ }));
    await screen.findByRole("link", { name: /Voltar para Tasks/ });
    expect(wash?.body).toBe("Anotação pendente");
  });
});
