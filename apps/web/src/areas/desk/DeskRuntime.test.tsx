// The desk-runtime settings of a bridge (sector, intake process, persona, FAQ, grants, debounce, tools) and the
// status chips of a conversation. The fake server has no sectors, processes, decisions or FAQ, so these tests
// answer them here, and keep the binding fields a bridge PATCH sends.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type * as T from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import { type DeskRuntimeForm, faqEntries, formOf, patchOf } from "./deskRuntime.ts";

const WS = "workspace_birchwood";
const BRIDGES = `/workspace/${WS}/settings/bridges`;
const DESK = `/workspace/${WS}/desk`;
const AT = "2026-11-14T11:00:00.000Z";
const actor: T.ActorRef = { id: "usr_jonas", type: "person" };

const sector = (id: string, name: string, extra: Partial<T.Sector> = {}): T.Sector => ({
  id,
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: AT,
  description: "",
  name,
  pausedAt: null,
  pausedReason: null,
  policy: {},
  slug: id,
  status: "active",
  updatedAt: AT,
  ...extra,
});
const SECTORS = [
  sector("sec_sales", "Vendas"),
  sector("sec_ops", "Operações", { status: "paused", pausedAt: AT }),
  sector("sec_old", "Antigo", { archivedAt: AT }),
];

const proc = (id: string, sectorId: string, name: string, status: T.ProcessStatus = "active"): T.Process => ({
  id,
  createdAt: AT,
  createdBy: null,
  description: "",
  draftSpec: null,
  name,
  pausedReason: null,
  sectorId,
  status,
  updatedAt: AT,
  version: 1,
});
const PROCESSES = [
  proc("prc_intake", "sec_sales", "Orçamento"),
  proc("prc_gone", "sec_sales", "Pedido antigo", "archived"),
  proc("prc_ops", "sec_ops", "Expedição"),
];

const FAQ: Record<string, { pageIds: string[]; text: string }> = {
  sec_sales: {
    pageIds: ["kp_1", "kp_2"],
    text: "## Prazos de entrega\n\nEntregamos em 5 dias úteis.\n\n## Formas de pagamento\n\nPix, boleto e cartão.",
  },
  sec_ops: { pageIds: [], text: "" },
};

const summary = (id: string, title: string, kind: "database" | "linked", tableId: string | null) => ({
  id,
  createdBy: actor,
  icon: null,
  kind,
  page: null,
  rowCount: 3,
  tableId,
  title,
  updatedAt: AT,
});
const BASES: T.BaseSummary[] = [
  summary("base_catalog", "Catálogo", "database", "tbl_catalog"),
  summary("base_linked", "Visão ligada", "linked", null),
  summary("base_prices", "Preços", "database", "tbl_prices"),
];
const view = (id: string, name: string, databaseId: string, tableId: string): T.BaseView => ({
  id,
  config: {},
  databaseId,
  name,
  position: "a",
  tableId,
  type: "table",
});
const table = (id: string, databaseId: string, defs: T.BasePropDef[]): T.BaseTable => ({
  id,
  databaseId,
  defs,
  formulaErrors: {},
  name: "Tabela",
  recalc: { done: 1, pending: false, version: 1 },
  schemaVersion: 1,
  titlePropId: defs[0]?.id ?? "",
});
const BASE_DETAIL: Record<string, T.Base> = {
  base_catalog: {
    ...summary("base_catalog", "Catálogo", "database", "tbl_catalog"),
    deletable: true,
    relationTargets: [],
    tables: [
      table("tbl_catalog", "base_catalog", [
        { id: "p_name", name: "Produto", type: "text" },
        { id: "p_price", name: "Preço", type: "number" },
        { id: "p_supplier", name: "Fornecedor", type: "relation", relation: { tableId: "tbl_x" } },
      ]),
    ],
    views: [
      view("view_public", "Público", "base_catalog", "tbl_catalog"),
      view("view_internal", "Interno", "base_catalog", "tbl_catalog"),
    ],
  },
  base_prices: {
    ...summary("base_prices", "Preços", "database", "tbl_prices"),
    deletable: true,
    relationTargets: [],
    tables: [table("tbl_prices", "base_prices", [{ id: "q_item", name: "Item", type: "text" }])],
    views: [view("view_prices", "Tabela de preços", "base_prices", "tbl_prices")],
  },
};
const CALENDARS: T.OutsideCalendar[] = [
  { id: "cal_team", busyCount: 4, error: null, fetchedAt: AT, host: "cal.example", name: "Agenda do time" },
  { id: "cal_owner", busyCount: 1, error: null, fetchedAt: AT, host: "cal.example", name: "Agenda da Ana" },
];
const HANDOFF: T.DecisionItem = {
  id: "dec_handoff",
  approvalId: null,
  createdAt: AT,
  createdBy: null,
  dueAt: null,
  effect: null,
  kind: "desk_handoff",
  payload: { bridgeId: "brg_wa_uazapi" },
  processRunId: null,
  resolution: null,
  resolvedAt: null,
  resolvedBy: null,
  sectorId: "sec_sales",
  status: "pending",
  subjectId: "conv_wa_1",
  subjectKind: "desk_conversation",
  summary: "Cliente pediu um desconto fora da tabela",
  title: "Camila Ferreira quer falar com alguém",
  updatedAt: AT,
};
const RUN: T.ProcessRun = {
  id: "run_intake_1",
  costUsd: 0,
  createdAt: AT,
  error: null,
  errorCode: null,
  finishedAt: null,
  input: { conversationId: "conv_wa_1" },
  mode: "live",
  output: null,
  processId: "prc_intake",
  routineId: null,
  sectorId: "sec_sales",
  startedAt: AT,
  startedBy: null,
  status: "running",
  trigger: "desk",
  version: 1,
  wait: null,
  wouldDo: null,
};

/** Answers the desk runtime's reads, and keeps what each bridge PATCH sends (also on the stored bridge). */
function withDeskRuntime(server: FakeServer = newServer()) {
  const patches: { bridgeId: string; body: T.UpdateDeskBridgeInput }[] = [];
  const original = server.fetch.bind(server);
  server.fetch = (jar) => {
    const fetch = original(jar);
    return async (url, init) => {
      const u = new URL(String(url), "https://vanr.test");
      const path = u.pathname.replace(`/api/v1/workspaces/${WS}`, "");
      const verb = (init?.method ?? "GET").toUpperCase();
      const json = (body: unknown) => Response.json(body);
      if (verb === "PATCH" && path.startsWith("/desk/bridges/")) {
        const bridgeId = path.split("/")[3] ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as T.UpdateDeskBridgeInput;
        patches.push({ bridgeId, body });
        const stored = server.desk.bridges.find((b) => b.id === bridgeId);
        if (stored) {
          if (body.sectorId !== undefined) stored.sectorId = body.sectorId;
          if (body.intakeProcessId !== undefined) stored.intakeProcessId = body.intakeProcessId;
          if (body.outboundPersona !== undefined) stored.outboundPersona = body.outboundPersona;
          if (body.deskConfig !== undefined) stored.deskConfig = body.deskConfig;
        }
        return fetch(url, init);
      }
      if (verb !== "GET") return fetch(url, init);
      if (path === "/sectors") return json({ sectors: SECTORS });
      if (path === "/processes") {
        const sectorId = u.searchParams.get("sectorId");
        return json({ processes: PROCESSES.filter((p) => !sectorId || p.sectorId === sectorId) });
      }
      const runs = /^\/processes\/([^/]+)\/runs$/.exec(path);
      if (runs) return json({ runs: runs[1] === "prc_intake" ? [RUN] : [], nextCursor: null });
      const one = /^\/processes\/([^/]+)$/.exec(path);
      if (one) return json({ process: PROCESSES.find((p) => p.id === one[1]) });
      if (path === "/wiki/faq") {
        const sectorId = u.searchParams.get("sectorId") ?? "";
        const pkg = FAQ[sectorId] ?? { pageIds: [], text: "" };
        return json({ ...pkg, compiledAt: AT, hash: "h", sectorId, workspaceId: WS });
      }
      if (path === "/bases") return json({ bases: BASES });
      const base = /^\/bases\/([^/]+)$/.exec(path);
      if (base) return json(BASE_DETAIL[base[1] ?? ""]);
      if (path === "/calendar/outside-calendars") return json({ calendars: CALENDARS });
      if (path === "/decisions") return json({ decisions: [HANDOFF], nextCursor: null });
      return fetch(url, init);
    };
  };
  return { server, patches };
}

const bridge = (server: FakeServer, id: string) => {
  const found = server.desk.bridges.find((b) => b.id === id);
  if (!found) throw new Error(`no seeded bridge ${id}`);
  return found;
};

async function openRuntime(app: Awaited<ReturnType<typeof renderApp>>, label: string) {
  const list = await screen.findByRole("list", { name: "Desk bridges" });
  await app.user.click(within(list).getByRole("button", { name: `Customer service settings for ${label}` }));
  return screen.findByRole("dialog", { name: `Customer service · ${label}` });
}

describe("Settings -> Bridges: desk runtime", () => {
  test("an unbound bridge says auto-reply is paused until it is bound to a sector and an intake process", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_cloud").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const list = await screen.findByRole("list", { name: "Desk bridges" });
    const rowOf = (label: string) => within(list).getByText(label).closest("li") as HTMLElement;

    expect(within(rowOf("WhatsApp Comercial")).getByText("Not bound to a sector")).toBeDefined();
    expect(within(rowOf("WhatsApp Suporte Oficial")).queryByText("Not bound to a sector") === null).toBe(
      true,
    );
    expect(await within(rowOf("WhatsApp Suporte Oficial")).findByText("· Sector: Vendas")).toBeDefined();

    const dialog = await openRuntime(app, "WhatsApp Comercial");
    expect(
      within(dialog).getByText(/Auto-reply stays paused until this bridge answers for a sector/),
    ).toBeDefined();
    expect(within(dialog).getByRole("combobox", { name: "Intake process" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(
      within(dialog).getByText("Bind a sector to see the FAQ this bridge would answer from."),
    ).toBeDefined();

    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Answers for" }), "Vendas");
    expect(screen.queryByRole("option", { name: "Antigo" }) === null).toBe(true);
    await waitFor(() => expect(within(dialog).queryByText("Not bound to a sector") === null).toBe(true));

    // The compiled FAQ the sector's channel answers from.
    const faq = await within(dialog).findByRole("list", { name: "FAQ pages" });
    expect(within(dialog).getByText(/2 pages/)).toBeDefined();
    expect(within(faq).getByText("Prazos de entrega")).toBeDefined();
    expect(within(faq).getByText("Pix, boleto e cartão.")).toBeDefined();
    expect(within(dialog).getByRole("link", { name: "Open the wiki" }).getAttribute("href")).toBe(
      `/workspace/${WS}/wiki`,
    );

    const intake = within(dialog).getByRole("combobox", { name: "Intake process" });
    await waitFor(() => expect(intake.hasAttribute("disabled")).toBe(false));
    await chooseOption(app, intake, "Orçamento");
    expect(screen.queryByRole("option", { name: "Pedido antigo" }) === null).toBe(true);

    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Customer service settings saved.")).toBeDefined();
    expect(patches).toEqual([
      { bridgeId: "brg_wa_uazapi", body: { sectorId: "sec_sales", intakeProcessId: "prc_intake" } },
    ]);
    await waitFor(() =>
      expect(within(rowOf("WhatsApp Comercial")).queryByText("Not bound to a sector") === null).toBe(true),
    );
    expect(within(rowOf("WhatsApp Comercial")).getByText("· Sector: Vendas")).toBeDefined();
  });

  test("a paused sector warns, an empty FAQ points to the wiki, and switching sector drops the intake process", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), { sectorId: "sec_sales", intakeProcessId: "prc_intake" });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");

    await chooseOption(
      app,
      within(dialog).getByRole("combobox", { name: "Answers for" }),
      "Operações (paused)",
    );
    expect(
      await within(dialog).findByText(
        "Operações is paused, so this bridge won't reply on its own until it resumes.",
      ),
    ).toBeDefined();
    expect(await within(dialog).findByText("No official FAQ yet")).toBeDefined();
    expect(within(dialog).getByRole("link", { name: "Open the wiki" })).toBeDefined();
    expect(within(dialog).getByRole("combobox", { name: "Intake process" }).textContent).toContain(
      "No intake process",
    );

    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({ sectorId: "sec_ops", intakeProcessId: null });
  });

  test("the outbound persona needs a name before a signature or tone, and saves only what changed", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const save = within(dialog).getByRole("button", { name: "Save settings" });

    await app.user.type(within(dialog).getByLabelText("Signature (optional)"), "Equipe Birchwood");
    expect(within(dialog).getByText("Give the persona a name to use a signature or tone.")).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);

    await app.user.type(within(dialog).getByLabelText("Name customers see"), "  Atendimento Birchwood ");
    expect(save.hasAttribute("disabled")).toBe(false);
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      outboundPersona: { name: "Atendimento Birchwood", signature: "Equipe Birchwood", tone: null },
    });
  });

  test("grants specific Base views and columns and calendar free/busy only, never derived columns", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { bases: [{ databaseId: "base_prices", viewIds: ["view_prices"], columns: ["q_item"] }] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const save = within(dialog).getByRole("button", { name: "Save settings" });
    const grants = within(dialog).getByRole("list", { name: "Bases" });

    await app.user.click(within(dialog).getByRole("button", { name: "Grant a Base" }));
    const catalog = await within(grants).findByRole("listitem", { name: "Catálogo" });
    expect(within(catalog).queryByText("Visão ligada") === null).toBe(true);
    expect(save.hasAttribute("disabled")).toBe(true);

    const views = await within(catalog).findByRole("group", { name: "Views" });
    const columns = within(catalog).getByRole("group", { name: "Columns" });
    expect(within(columns).queryByRole("button", { name: "Fornecedor" }) === null).toBe(true);
    await app.user.click(within(views).getByRole("button", { name: "Público" }));
    await app.user.click(within(columns).getByRole("button", { name: "Preço" }));
    expect(
      within(catalog).getByText("Include a text column so the bridge can search this Base."),
    ).toBeDefined();
    await app.user.click(within(columns).getByRole("button", { name: "Produto" }));
    expect(
      within(catalog).queryByText("Include a text column so the bridge can search this Base.") === null,
    ).toBe(true);

    const prices = within(grants).getByRole("listitem", { name: "Preços" });
    await app.user.click(within(prices).getByRole("button", { name: "Remove Preços" }));
    await app.user.click(within(dialog).getByRole("checkbox", { name: "Agenda do time" }));
    expect(save.hasAttribute("disabled")).toBe(false);

    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      deskConfig: {
        bases: [{ databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_price", "p_name"] }],
        calendarAvailability: { calendarIds: ["cal_team"] },
        tools: [],
      },
    });
  });

  test("the debounce window keeps to the server's bounds and only customer-service tools can be switched on", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const save = within(dialog).getByRole("button", { name: "Save settings" });

    const tools = within(dialog).getByRole("group", { name: "Desk tools" });
    expect(
      within(tools)
        .getAllByRole("switch")
        .map((s) => s.getAttribute("aria-checked")),
    ).toEqual(["false", "false", "false", "true", "false"]);
    const handoff = within(tools).getByRole("switch", { name: "Hand off to a person" });
    expect(handoff.hasAttribute("disabled")).toBe(true);
    await app.user.click(within(tools).getByRole("switch", { name: "Search the catalog" }));
    expect(within(tools).getByText("Grant a Base for this tool to work.")).toBeDefined();

    const debounce = within(dialog).getByRole("combobox", { name: "Wait before replying" });
    expect(debounce.textContent).toContain("Default (1.5 s)");
    await chooseOption(app, debounce, "Custom");
    const ms = within(dialog).getByRole("spinbutton", { name: "Wait (milliseconds)" });
    await app.user.clear(ms);
    await app.user.type(ms, "70000");
    expect(within(dialog).getByText("Enter a whole number of milliseconds from 0 to 60000.")).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.clear(ms);
    await app.user.type(ms, "2500");
    expect(save.hasAttribute("disabled")).toBe(false);

    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      deskConfig: { bases: [], calendarAvailability: null, debounceMs: 2500, tools: ["catalog_search"] },
    });
  });

  test("pt-BR: the unbound banner and the dialog speak Portuguese", async () => {
    const { server } = withDeskRuntime();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server, languages: ["pt-BR"] });
    const list = await screen.findByRole("list", { name: "Pontes de atendimento" });
    expect(within(list).getAllByText("Sem setor vinculado").length).toBe(server.desk.bridges.length);
    await app.user.click(
      within(list).getByRole("button", { name: "Configurar o atendimento automático de WhatsApp Comercial" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Atendimento automático · WhatsApp Comercial" });
    expect(within(dialog).getByRole("combobox", { name: "Atende pelo setor" })).toBeDefined();
    expect(within(dialog).getByRole("switch", { name: "Passar para uma pessoa" })).toBeDefined();
  });
});

describe("Desk conversation status chips", () => {
  test("show the open handoff, the desk-started process run and the sector, each linking to its page", async () => {
    const { server } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), { sectorId: "sec_sales", intakeProcessId: "prc_intake" });
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    const chips = await screen.findByRole("list", { name: "Conversation status" });

    const handoff = await within(chips).findByRole("link", { name: "Handed off to a person" });
    expect(handoff.getAttribute("href")).toBe(`/workspace/${WS}/decisions/dec_handoff`);
    const run = await within(chips).findByRole("link", { name: "Orçamento: running" });
    expect(run.getAttribute("href")).toBe(`/workspace/${WS}/processes/prc_intake/runs/run_intake_1`);
    const sectorLink = await within(chips).findByRole("link", { name: "Sector: Vendas" });
    expect(sectorLink.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    expect(within(chips).queryByText("No sector · auto-reply paused") === null).toBe(true);

    // Another conversation, on an unbound bridge: auto-reply paused, and Camila's handoff is not its own.
    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    await screen.findByText("Studio Maré", { selector: "h2" });
    const other = await screen.findByRole("list", { name: "Conversation status" });
    await waitFor(() => expect(other.getAttribute("aria-busy") === null).toBe(true));
    expect(within(other).getByText("No sector · auto-reply paused")).toBeDefined();
    expect(within(other).queryByText("Handed off to a person") === null).toBe(true);
    expect(within(other).queryByText("Sector: Vendas") === null).toBe(true);
  });
});

describe("desk runtime form", () => {
  const base = (): T.DeskBridge =>
    ({
      ...newServer().desk.bridges[0],
      sectorId: "sec_sales",
      intakeProcessId: "prc_intake",
      outboundPersona: { name: "Ana", signature: null, tone: null },
      deskConfig: { tools: ["catalog_search"], debounceMs: 3000 },
    }) as T.DeskBridge;

  test("an untouched form saves nothing", () => {
    const b = base();
    expect(patchOf(b, formOf(b))).toEqual({});
  });

  test("unbinding the sector lets go of the intake process too", () => {
    const b = base();
    const f: DeskRuntimeForm = { ...formOf(b), sectorId: null };
    expect(patchOf(b, f)).toEqual({ sectorId: null, intakeProcessId: null });
  });

  test("a persona with no name is no persona", () => {
    const b = base();
    const f: DeskRuntimeForm = { ...formOf(b), persona: { name: " ", signature: "", tone: "" } };
    expect(patchOf(b, f)).toEqual({ outboundPersona: null });
  });

  test("the compiled FAQ splits into its pages", () => {
    expect(faqEntries("## A\n\nfirst line\nsecond\n\n## B\n\n")).toEqual([
      { title: "A", snippet: "first line second" },
      { title: "B", snippet: "" },
    ]);
    expect(faqEntries("")).toEqual([]);
  });
});
