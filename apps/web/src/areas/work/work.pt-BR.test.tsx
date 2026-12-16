// The issues in Portuguese. Assertions on Portuguese text live in a `*.pt-BR.test.tsx` file.
import { expect, test } from "bun:test";

// The fixtures are in UTC: the screens read them in the same zone wherever the tests run.
process.env.TZ = "UTC";

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";

test("the board and an issue, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/issues?view=board",
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });
  await screen.findByRole("heading", { level: 1, name: "Tarefas" });
  const todo = screen.getByRole("region", { name: /^A fazer/ });
  expect(within(todo).getByRole("img", { name: "1 de 2 critérios cumpridos" })).toBeDefined();
  expect(within(todo).getByRole("img", { name: "Prioridade: Alta" })).toBeDefined();
  fireEvent.keyDown(within(todo).getByRole("button", { name: "Mover #1" }), { key: " " });
  expect(screen.getByRole("status").textContent).toBe("#1 pega em A fazer, posição 1 de 1.");
  fireEvent.keyDown(screen.getByRole("button", { name: "Mover #1" }), { key: "Escape" });
  await app.user.click(screen.getByRole("button", { name: "Mais" }));
  expect(await screen.findByRole("menuitem", { name: "Ver como lista" })).toBeDefined();
  await app.user.keyboard("{Escape}");
  await app.user.click(screen.getByRole("button", { name: "Todas as tarefas" }));
  expect(await screen.findByRole("menuitem", { name: "Mostrar canceladas" })).toBeDefined();
  await app.user.keyboard("{Escape}");
  await app.user.click(within(todo).getByRole("link", { name: "Reprint the spring catalogue" }));
  await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
  expect(screen.getByText(/^#1, aberta por Ana Beatriz Souza /)).toBeDefined();
  expect(screen.getByRole("region", { name: "Checklists" })).toBeDefined();
  expect(screen.getByText("Etiquetas")).toBeDefined();
  expect(screen.queryByRole("region", { name: "Critérios de aceite" }) === null).toBe(true);
  expect(screen.queryByRole("button", { name: "Entregar a Scout" }) === null).toBe(true);
  expect(await screen.findByText(/Ana Beatriz Souza abriu a tarefa/)).toBeDefined();
  await app.user.click(screen.getByRole("button", { name: "Delegação e IA" }));
  expect(screen.getByRole("region", { name: "Critérios de aceite" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Entregar a Scout" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Publicar comentário" })).toBeDefined();
});

test("the calendar and the routines, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/calendar",
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });
  await screen.findByRole("heading", { level: 1, name: "Agenda" });
  expect(screen.getByText("9 de nov. – 15 de nov. de 2026")).toBeDefined();
  expect(screen.getByRole("group", { name: "Horários sugeridos" })).toBeDefined();
  expect(screen.getByText("Scout sugere um horário")).toBeDefined();
  const wednesday = screen.getByRole("region", { name: /^quarta-feira/ });
  expect(
    within(wednesday).getByRole("link", { name: "Prazo: #1 Reprint the spring catalogue" }),
  ).toBeDefined();
  await app.user.click(screen.getByRole("button", { name: "Novo evento" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Novo evento" }));
  expect(dialog.getByRole("combobox", { name: "Repete" }).textContent).toBe("Não repete");
  await app.user.click(dialog.getByRole("button", { name: "Cancelar" }));

  // The routines sit in the Sectors place: its rail button, then the routines in its column.
  await app.user.click(
    within(screen.getByRole("navigation", { name: "Áreas" })).getByRole("link", { name: "Setores" }),
  );
  await app.user.click(
    await within(screen.getByRole("complementary", { name: "Barra do espaço de trabalho" })).findByRole(
      "link",
      {
        name: "Rotinas",
      },
    ),
  );
  const routines = within(await screen.findByRole("list", { name: "Fora de um setor" }));
  expect(routines.getByText("Todo dia às 09:00")).toBeDefined();
  expect(routines.getByText("Ainda não rodou")).toBeDefined();
  expect(routines.getByRole("switch", { name: "Executar Invoice watcher" })).toBeDefined();
  await app.user.click(routines.getByRole("link", { name: "Morning digest" }));
  const digest = within(await screen.findByRole("region", { name: "Morning digest" }));
  expect(digest.getByText("Todo dia às 09:00. Numa conversa direta com o agente.")).toBeDefined();
  expect(digest.getByRole("switch", { name: "Ligada" })).toBeDefined();
  expect(digest.getByRole("button", { name: "Executar agora" })).toBeDefined();
});

test("the assignments, in Portuguese", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/assignments",
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });
  await screen.findByRole("heading", { level: 1, name: "Atribuições" });
  const waiting = within(await screen.findByRole("list", { name: "Esperando você" }));
  const paper = waiting.getByRole("link", { name: /Restock the paper room/ });
  expect(within(paper).getByText("1 decisão e mais 2")).toBeDefined();
  expect(screen.getByRole("button", { name: "Mostrar 1 atribuição encerrada" })).toBeDefined();
  await app.user.click(paper);
  const panel = within(await screen.findByRole("region", { name: "Atribuição" }));
  expect(panel.getByText("trabalhando")).toBeDefined();
  expect(panel.getByText("Dono")).toBeDefined();
  expect(panel.getByText("1 execução")).toBeDefined();
  expect(panel.getByRole("button", { name: "Pausar" })).toBeDefined();
  const decision = within(await panel.findByRole("article", { name: "Decisão" }));
  expect(decision.getByText("espera você")).toBeDefined();
  expect(decision.getByRole("button", { name: "Escolher Northpaper" })).toBeDefined();
  expect(decision.getByText("recomendada")).toBeDefined();
});

test("os limites em dólares usam a vírgula decimal: o ponto é separador de milhar", async () => {
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/routines",
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });
  await app.user.click(await screen.findByRole("button", { name: "Nova rotina" }));
  const form = within(await screen.findByRole("form", { name: "Nova rotina" }));
  await app.user.click(form.getByText("Limites"));
  const cost = form.getByRole("textbox", { name: "O máximo que pode gastar por execução (USD)" });
  await app.user.clear(cost);
  await app.user.type(cost, "1.000");
  expect(
    form.getByText(/^Um valor de 0,01 a 100, escrito como 1,50, sem separador de milhar\.$/),
  ).toBeDefined();
  await app.user.clear(cost);
  await app.user.type(cost, "1.5");
  expect(form.getByText(/^Um valor de 0,01 a 100/)).toBeDefined();
  await app.user.clear(cost);
  await app.user.type(cost, "1,5");
  expect(form.queryByText(/^Um valor de 0,01 a 100/) === null).toBe(true);
});

test("o limite de gasto de uma atribuição usa a vírgula decimal", async () => {
  const server = newServer();
  const paper = server.assignments.assignments.find((each) => each.id === "asg_paper");
  if (paper !== undefined) paper.limits = { ...paper.limits, dollars: 2.5 };
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/assignments/asg_paper",
    server,
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });
  const panel = within(await screen.findByRole("region", { name: "Atribuição" }));
  await app.user.click(panel.getByRole("button", { name: "Como roda" }));
  const dollars = await panel.findByRole("textbox", { name: "Limite de gasto (USD)" });
  // What is saved shows as Portuguese writes it.
  expect((dollars as HTMLInputElement).value).toBe("2,5");
  await app.user.clear(dollars);
  await app.user.type(dollars, "1.000");
  expect(panel.getByText(/^Um valor de 0 a .*, escrito como 1,50, sem separador de milhar\.$/)).toBeDefined();
  expect((panel.getByRole("button", { name: "Salvar limites" }) as HTMLButtonElement).disabled).toBe(true);
  await app.user.clear(dollars);
  await app.user.type(dollars, "1.5");
  expect((panel.getByRole("button", { name: "Salvar limites" }) as HTMLButtonElement).disabled).toBe(true);
  await app.user.clear(dollars);
  await app.user.type(dollars, "1,5");
  await app.user.click(panel.getByRole("button", { name: "Salvar limites" }));
  await waitFor(() =>
    expect(server.assignments.assignments.find((each) => each.id === "asg_paper")?.limits.dollars).toBe(1.5),
  );
});
