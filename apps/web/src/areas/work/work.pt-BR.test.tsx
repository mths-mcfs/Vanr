// The issues in Portuguese. Assertions on Portuguese text live in a `*.pt-BR.test.tsx` file.
import { expect, test } from "bun:test";

// The fixtures are in UTC: the screens read them in the same zone wherever the tests run.
process.env.TZ = "UTC";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors } from "../sectors/fake-sectors.test.ts";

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

function isoOffset(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

test("o projeto, as 4 visões, templates e a paleta de comandos falam português", async () => {
  const server = newServer();
  const first = server.work.issues.find((issue) => issue.number === 1);
  const second = server.work.issues.find((issue) => issue.number === 2);
  if (first !== undefined) {
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";
    first.startDate = isoOffset(-1);
    first.dueDate = isoOffset(2);
  }
  if (second !== undefined) {
    second.projectId = "prj_catalogue";
    second.columnId = "col_prj_catalogue_in_progress";
    second.startDate = null;
    second.dueDate = null;
  }

  const app = await renderApp({
    path: "/workspace/workspace_birchwood/projects/prj_catalogue",
    server,
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });

  await screen.findByRole("heading", { level: 1, name: "Spring catalogue" });
  expect(screen.getByText("Espaço de trabalho")).toBeDefined();
  expect(screen.getByText("2 abertas")).toBeDefined();

  const viewTabs = within(screen.getByRole("tablist", { name: "Visões do projeto" })).getAllByRole("tab");
  expect(viewTabs.map((tab) => tab.textContent)).toEqual(["Lista", "Quadro", "Calendário", "Cronograma"]);
  expect(screen.getByRole("button", { name: "Templates" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Status" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Configurações" })).toBeDefined();

  // List view headers in Portuguese.
  const listRegion = await screen.findByRole("region", { name: "Lista de tarefas do projeto" });
  expect(within(listRegion).getAllByText("Tarefa").length).toBeGreaterThan(0);
  expect(within(listRegion).getAllByText("Responsável").length).toBeGreaterThan(0);
  expect(within(listRegion).getAllByText("Prioridade").length).toBeGreaterThan(0);
  expect(within(listRegion).getAllByText("Prazo").length).toBeGreaterThan(0);

  // Board view in Portuguese.
  await app.user.click(screen.getByRole("tab", { name: "Quadro" }));
  await screen.findByRole("region", { name: "Quadro do projeto" });

  // Calendar view in Portuguese.
  await app.user.click(screen.getByRole("tab", { name: "Calendário" }));
  await screen.findByRole("region", { name: "Calendário do projeto" });
  expect(screen.getByRole("button", { name: "Hoje" })).toBeDefined();
  expect(screen.getByRole("group", { name: "Escala do calendário" })).toBeDefined();

  // Timeline view in Portuguese.
  await app.user.click(screen.getByRole("tab", { name: "Cronograma" }));
  await screen.findByRole("region", { name: "Cronograma do projeto" });
  expect(screen.getByRole("group", { name: "Zoom do cronograma" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Sem data" })).toBeDefined();

  // Templates menu and project template gallery in Portuguese.
  await app.user.click(screen.getByRole("button", { name: "Templates" }));
  expect(await screen.findByRole("menuitem", { name: "Nova tarefa a partir de template" })).toBeDefined();
  expect(screen.getByRole("menuitem", { name: "Salvar projeto como template" })).toBeDefined();
  await app.user.click(screen.getByRole("menuitem", { name: "Novo projeto a partir de template" }));
  const tplDialog = await screen.findByRole("dialog", { name: "Templates de projeto" });
  expect(within(tplDialog).getByRole("button", { name: "Usar" })).toBeDefined();
  await app.user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

  // CommandPalette projects group in Portuguese.
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "k", ctrlKey: true });
  });
  await screen.findByRole("combobox", { name: "Buscar ou ir para" });
  const projectsGroup = await screen.findByRole("group", { name: "Projetos" });
  expect(within(projectsGroup).getByRole("option", { name: "Spring catalogue" })).toBeDefined();
});

test("detalhes humanos da tarefa (subtarefas, checklists, anexos, links e menções) falam português", async () => {
  const server = newServer();
  const seeded = server.work.issues.find((issue) => issue.number === 1);
  if (seeded === undefined) throw new Error("Expected seeded issue #1");
  seeded.sessionCapUsd = 12;
  const app = await renderApp({
    path: "/workspace/workspace_birchwood/issues/1",
    server,
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });

  await screen.findByRole("heading", { level: 1, name: "Reprint the spring catalogue" });
  expect(screen.getByRole("region", { name: "Checklists" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Adicionar checklist" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Anexos" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Enviar arquivo" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Escolher do Drive" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Links" })).toBeDefined();
  const relationsRegion = screen.getByRole("region", { name: "Ligações" });
  expect(within(relationsRegion).getByRole("textbox", { name: "Título da nova subtarefa" })).toBeDefined();
  expect(within(relationsRegion).getByRole("combobox", { name: "Bloqueada por…" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Anexar arquivo ao comentário" })).toBeDefined();
  // AI/delegation controls stay tucked away behind the drawer by default.
  expect(screen.queryByText("Teto por sessão (US$)") === null).toBe(true);
  expect(screen.queryByText("Cap per session (US$)") === null).toBe(true);

  // Expanding the delegation drawer reveals the session cap in Portuguese (never English).
  await app.user.click(screen.getByRole("button", { name: "Delegação e IA" }));
  expect(await screen.findByText("Teto por sessão (US$)")).toBeDefined();
  expect(screen.queryByText("Cap per session (US$)") === null).toBe(true);

  await app.user.click(screen.getByRole("button", { name: "Adicionar link" }));
  const linksRegion = screen.getByRole("region", { name: "Links" });
  expect(within(linksRegion).getByRole("button", { name: "Página da Wiki" })).toBeDefined();
  expect(within(linksRegion).getByRole("button", { name: "Base" })).toBeDefined();
  expect(within(linksRegion).getByRole("button", { name: "Registro de Base" })).toBeDefined();
  expect(within(linksRegion).getByRole("button", { name: "URL externa" })).toBeDefined();

  const composer = screen.getByRole("textbox", { name: "Comentário" });
  await app.user.type(composer, "@");
  const suggestions = await screen.findByRole("listbox", { name: "Sugestões de menção ou referência" });
  expect(within(suggestions).getByText("Pessoas")).toBeDefined();
});

test("Meu Trabalho agrupa tarefas em 4 faixas em português", async () => {
  const server = newServer();
  const base = server.work.issues[0];
  if (base === undefined) throw new Error("Expected seeded issue");
  for (const issue of server.work.issues) issue.assignee = null;
  server.work.issues.push(
    {
      ...base,
      id: "iss_pt_overdue",
      number: 51,
      title: "Fechar fatura da gráfica",
      status: "todo",
      columnId: "col_prj_catalogue_todo",
      projectId: "prj_catalogue",
      assignee: { type: "person", id: "usr_ana" },
      dueDate: isoOffset(-2),
    },
    {
      ...base,
      id: "iss_pt_today",
      number: 52,
      title: "Revisar prova de capa",
      status: "todo",
      assignee: { type: "person", id: "usr_ana" },
      dueDate: isoOffset(0),
    },
    {
      ...base,
      id: "iss_pt_upcoming",
      number: 53,
      title: "Agendar entrega de papel",
      status: "todo",
      assignee: { type: "person", id: "usr_ana" },
      dueDate: isoOffset(4),
    },
    {
      ...base,
      id: "iss_pt_nodate",
      number: 54,
      title: "Organizar amostras de tinta",
      status: "todo",
      assignee: { type: "person", id: "usr_ana" },
      dueDate: null,
    },
  );

  await renderApp({
    path: "/workspace/workspace_birchwood/my-work",
    server,
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });

  await screen.findByRole("heading", { level: 1, name: "Meu Trabalho" });
  expect(await screen.findByRole("list", { name: /^Atrasadas/ })).toBeDefined();
  expect(screen.getByRole("list", { name: /^Hoje/ })).toBeDefined();
  expect(screen.getByRole("list", { name: /^Próximos dias/ })).toBeDefined();
  expect(screen.getByRole("list", { name: /^Sem data/ })).toBeDefined();
  expect(screen.getByRole("button", { name: "Concluir #51 Fechar fatura da gráfica" })).toBeDefined();
});

test("o grupo de projetos no setor fala português", async () => {
  const server = newServer();
  new FakeSectors(server);
  const first = server.work.issues.find((issue) => issue.number === 1);
  if (first !== undefined) {
    first.projectId = "prj_catalogue";
    first.columnId = "col_prj_catalogue_todo";
  }

  await renderApp({
    path: "/workspace/workspace_birchwood/sectors/sec_print",
    server,
    signedInAs: "usr_ana",
    languages: ["pt-BR"],
  });

  await screen.findByRole("heading", { level: 1, name: "Print" });
  const projects = await screen.findByRole("group", { name: "Projetos" });
  const catalogue = await within(projects).findByRole("link", { name: /Spring catalogue/ });
  expect(within(catalogue).getByText("Espaço de trabalho")).toBeDefined();
  expect(within(catalogue).getByText("1 aberta")).toBeDefined();
  expect(within(projects).getByRole("button", { name: "Novo projeto" })).toBeDefined();
});
