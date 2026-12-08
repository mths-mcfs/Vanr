// The desk-runtime settings of a bridge (sector, intake process, persona, FAQ, grants, debounce, tools) and the
// status chips of a conversation. The fake server has no sectors, processes, FAQ or conversation runtime state, so
// these tests answer them here, keep the binding fields a bridge PATCH sends, and refuse one sent against an older
// version of the bridge as the server does.
import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import type * as T from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { chooseOption, newServer, renderApp } from "../../../test/app.tsx";
import {
  baseGrantStatus,
  type DeskRuntimeForm,
  faqEntries,
  faqTitles,
  formOf,
  patchOf,
  rebaseForm,
} from "./deskRuntime.ts";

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
  proc("prc_draft", "sec_sales", "Rascunho de cadastro", "draft"),
  proc("prc_paused", "sec_sales", "Cadastro pausado", "paused"),
  proc("prc_ops", "sec_ops", "Expedição"),
];

// The first page has a subheading of its own: it stays in that page, and never takes the second page's place.
const FAQ: Record<string, { pageIds: string[]; text: string }> = {
  sec_sales: {
    pageIds: ["kp_1", "kp_2"],
    text: "## Prazos de entrega\n\nEntregamos em 5 dias úteis.\n\n## Sábados\n\nSó retirada.\n\n## Formas de pagamento\n\nPix, boleto e cartão.",
  },
  sec_ops: { pageIds: [], text: "" },
};
const page = (slug: string, title: string, extra: Partial<T.WikiPageSummary> = {}): T.WikiPageSummary => ({
  agentEdits: "direct",
  altTitles: [],
  excerpt: "",
  folder: "",
  locked: false,
  pinned: false,
  props: {},
  restricted: false,
  slug,
  sourceType: null,
  tags: [],
  title,
  updatedAt: AT,
  updatedBy: actor,
  version: 1,
  ...extra,
});
const faqPage = { docKind: "faq_external", docStatus: "official" } as const;
const WIKI_PAGES = [
  page("formas", "Formas de pagamento", { ...faqPage, sectorId: "sec_sales" }),
  page("prazos", "Prazos de entrega", { ...faqPage, sectorId: null }),
  page("rascunho", "Rascunho", { docKind: "faq_external", docStatus: "draft", sectorId: "sec_sales" }),
  page("expedicao", "Expedição", { ...faqPage, sectorId: "sec_ops" }),
  page("manual", "Manual interno"),
];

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
const SECTOR_MEMBERS: T.SectorMember[] = [
  { sectorId: "sec_sales", userId: "usr_jonas", role: "lead", createdAt: AT },
];

/**
 * Answers the desk runtime's reads, and keeps what each bridge PATCH sends (also on the stored bridge), with the
 * version it was made against apart. `hold` keeps the next PATCH's answer until it is released.
 */
function withDeskRuntime(server: FakeServer = newServer()) {
  const patches: { bridgeId: string; body: T.UpdateDeskBridgeInput }[] = [];
  const versions: (number | undefined)[] = [];
  const gate: { hold: Promise<void> | null } = { hold: null };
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
        const { expectedVersion, ...body } = JSON.parse(
          String(init?.body ?? "{}"),
        ) as T.UpdateDeskBridgeInput;
        const stored = server.desk.bridges.find((b) => b.id === bridgeId);
        if (gate.hold) await gate.hold;
        if (expectedVersion !== undefined && stored && stored.version !== expectedVersion)
          return Response.json(
            {
              error: { code: "version.stale", message: "Someone else changed this bridge since you read it" },
            },
            { status: 409 },
          );
        patches.push({ bridgeId, body });
        versions.push(expectedVersion);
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
      const one = /^\/processes\/([^/]+)$/.exec(path);
      if (one) return json({ process: PROCESSES.find((p) => p.id === one[1]) });
      if (path === "/wiki/faq") {
        const sectorId = u.searchParams.get("sectorId") ?? "";
        const pkg = FAQ[sectorId] ?? { pageIds: [], text: "" };
        return json({ ...pkg, compiledAt: AT, hash: "h", sectorId, workspaceId: WS });
      }
      if (path === "/wiki/pages") return json({ pages: WIKI_PAGES });
      if (path === "/bases") return json({ bases: BASES });
      const base = /^\/bases\/([^/]+)$/.exec(path);
      if (base) {
        const found = BASE_DETAIL[base[1] ?? ""];
        return found
          ? json(found)
          : Response.json({ error: { code: "not_found", message: "Base not found" } }, { status: 404 });
      }
      const members = /^\/sectors\/([^/]+)\/members$/.exec(path);
      if (members) return json({ members: SECTOR_MEMBERS.filter((m) => m.sectorId === members[1]) });
      if (path === "/calendar/outside-calendars") return json({ calendars: CALENDARS });
      return fetch(url, init);
    };
  };
  return { server, patches, versions, gate };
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
    // A page's own subheading stays in that page: both real pages show, the subheading isn't one.
    expect(within(faq).getByText("Formas de pagamento")).toBeDefined();
    expect(within(faq).queryByText("Sábados") === null).toBe(true);
    expect(within(faq).getByText("Entregamos em 5 dias úteis. ## Sábados Só retirada.")).toBeDefined();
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

describe("Settings -> Bridges: desk runtime, stale and unsafe states", () => {
  test("a dialog opened before another admin's change can't put back what they removed: it says so and keeps the edits", async () => {
    const { server, patches, versions } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { calendarAvailability: { calendarIds: ["cal_team"] }, tools: ["calendar_check"] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const opened = bridge(server, "brg_wa_uazapi").version;

    // Another admin revokes the calendar while the dialog is open.
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      deskConfig: { calendarAvailability: null, tools: [] },
      version: opened + 1,
    });
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Wait before replying" }), "3 s");
    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    expect((await screen.findAllByText("Someone else changed this bridge")).length).toBeGreaterThan(0);
    expect(patches).toEqual([]);

    const review = await within(dialog).findByRole("button", { name: "Review the latest settings" });
    const save = within(dialog).getByRole("button", { name: "Save settings" });
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.click(review);
    expect(
      within(dialog).getByRole("checkbox", { name: "Agenda do time" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(within(dialog).getByRole("combobox", { name: "Wait before replying" }).textContent).toContain(
      "3 s",
    );
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      deskConfig: { bases: [], calendarAvailability: null, debounceMs: 3000, tools: [] },
    });
    expect(versions).toEqual([opened + 1]);
  });

  test("nothing can be edited while a save is on its way, so what it sends is what the form showed", async () => {
    const { server, patches, gate } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const name = within(dialog).getByLabelText("Name customers see") as HTMLInputElement;
    await app.user.type(name, "First");
    let release = () => {};
    gate.hold = new Promise<void>((r) => {
      release = r;
    });
    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(name.closest("fieldset")?.disabled).toBe(true));
    await app.user.type(name, " Second");
    expect(name.value).toBe("First");
    gate.hold = null;
    release();
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({ outboundPersona: { name: "First", signature: null, tone: null } });
  });

  test("a granted calendar this admin can't list (a colleague's, or one deleted) shows checked and can be removed", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { calendarAvailability: { calendarIds: ["cal_team", "cal_colleague"] } },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const other = await within(dialog).findByRole("checkbox", {
      name: "Another person's or removed calendar",
    });
    expect(other.getAttribute("aria-checked")).toBe("true");
    expect(
      within(dialog).getByText("Not one of your calendars (cal_colleague). Uncheck it to remove the grant."),
    ).toBeDefined();
    await app.user.click(other);
    expect(
      within(dialog).queryByRole("checkbox", { name: "Another person's or removed calendar" }) === null,
    ).toBe(true);
    await app.user.click(within(dialog).getByRole("button", { name: "Save settings" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.calendarAvailability).toEqual({ calendarIds: ["cal_team"] });
  });

  test("granted views and columns the Base no longer offers show as removable, and block saving the grants until removed", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: {
        bases: [
          {
            databaseId: "base_catalog",
            viewIds: ["view_deleted", "view_public"],
            columns: ["p_supplier", "p_gone", "p_name"],
          },
        ],
      },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const catalog = await within(dialog).findByRole("listitem", { name: "Catálogo" });
    await within(catalog).findByText("Removed view");
    expect(within(catalog).getByText("Fornecedor (computed, can't be granted)")).toBeDefined();
    expect(within(catalog).getByText("Removed column")).toBeDefined();
    expect(
      within(catalog).getByText(
        "Some granted views or columns no longer exist or can't be granted anymore. Remove them to save.",
      ),
    ).toBeDefined();

    const save = within(dialog).getByRole("button", { name: "Save settings" });
    const tools = within(dialog).getByRole("group", { name: "Desk tools" });
    await app.user.click(within(tools).getByRole("switch", { name: "Search the catalog" }));
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByText("Fix the granted Bases before saving.")).toBeDefined();

    await app.user.click(within(catalog).getByRole("button", { name: "Remove Removed view" }));
    await app.user.click(
      within(catalog).getByRole("button", { name: "Remove Fornecedor (computed, can't be granted)" }),
    );
    await app.user.click(within(catalog).getByRole("button", { name: "Remove Removed column" }));
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.bases).toEqual([
      { databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_name"] },
    ]);
  });

  test("a Base grant needs a searchable column, and a Base that won't load can still be removed", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { bases: [{ databaseId: "base_gone", viewIds: ["view_x"], columns: ["c_x"] }] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    const save = within(dialog).getByRole("button", { name: "Save settings" });
    const grants = within(dialog).getByRole("list", { name: "Bases" });
    const gone = await within(grants).findByRole("listitem", { name: "base_gone" });
    expect(
      await within(gone).findByText(
        "This Base could not be loaded. Retry, or remove it to save other changes.",
      ),
    ).toBeDefined();
    await app.user.click(within(gone).getByRole("button", { name: "Remove base_gone" }));

    await app.user.click(within(dialog).getByRole("button", { name: "Grant a Base" }));
    const catalog = await within(grants).findByRole("listitem", { name: "Catálogo" });
    await app.user.click(
      within(await within(catalog).findByRole("group", { name: "Views" })).getByRole("button", {
        name: "Público",
      }),
    );
    await app.user.click(
      within(within(catalog).getByRole("group", { name: "Columns" })).getByRole("button", { name: "Preço" }),
    );
    expect(
      within(catalog).getByText("Include a text column so the bridge can search this Base."),
    ).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.click(
      within(within(catalog).getByRole("group", { name: "Columns" })).getByRole("button", {
        name: "Produto",
      }),
    );
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.bases).toEqual([
      { databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_price", "p_name"] },
    ]);
  });

  test("the grants say what the bound sector can reach, and warn when this admin's calendars are outside it", async () => {
    const { server } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_ops",
      deskConfig: { calendarAvailability: { calendarIds: ["cal_team"] } },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    expect(
      within(dialog).getByText(/reads a Base only if it belongs to the bound sector or is granted to it/),
    ).toBeDefined();
    expect(
      await within(dialog).findByText(
        "You're not a member of Operações, so the bridge can't read your calendars.",
      ),
    ).toBeDefined();
    await chooseOption(app, within(dialog).getByRole("combobox", { name: "Answers for" }), "Vendas");
    await waitFor(() => expect(within(dialog).queryByText(/You're not a member of/) === null).toBe(true));
  });

  test("only active processes can be chosen for intake, and a paused one already bound says it won't start", async () => {
    const { server } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      intakeProcessId: "prc_paused",
      deskConfig: { tools: ["trigger_sector_process"] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openRuntime(app, "WhatsApp Comercial");
    expect(
      await within(dialog).findByText(
        "Cadastro pausado is paused, so the bridge can't start it. Choose an active process.",
      ),
    ).toBeDefined();
    expect(
      within(dialog).getByText("The intake process isn't active, so this tool can't start it."),
    ).toBeDefined();
    const intake = within(dialog).getByRole("combobox", { name: "Intake process" });
    expect(intake.textContent).toContain("Cadastro pausado (paused)");
    await chooseOption(app, intake, "Orçamento");
    expect(screen.queryByRole("option", { name: "Rascunho de cadastro" }) === null).toBe(true);
    await waitFor(() =>
      expect(within(dialog).queryByText(/so the bridge can't start it/) === null).toBe(true),
    );
    expect(
      within(dialog).queryByText("The intake process isn't active, so this tool can't start it.") === null,
    ).toBe(true);
  });
});

describe("Desk conversation status chips", () => {
  const runtime = (r: Partial<T.DeskConversationRuntime>): T.DeskConversationRuntime => ({
    sectorId: null,
    sectorName: null,
    autoReplyStop: null,
    handoffDecisionId: null,
    processRun: null,
    ...r,
  });
  const conv = (server: FakeServer, id: string) => {
    const found = server.desk.conversations.find((c) => c.id === id);
    if (!found) throw new Error(`no seeded conversation ${id}`);
    return found;
  };

  test("show the open handoff, the run started from the conversation and the sector, each linking to its page", async () => {
    const { server } = withDeskRuntime();
    conv(server, "conv_wa_1").runtime = runtime({
      sectorId: "sec_sales",
      sectorName: "Vendas",
      handoffDecisionId: "dec_handoff",
      processRun: {
        id: "run_intake_1",
        processId: "prc_intake",
        processName: "Orçamento",
        status: "running",
      },
    });
    conv(server, "conv_ig_1").runtime = runtime({ autoReplyStop: "no_sector" });
    const app = await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    const chips = await screen.findByRole("list", { name: "Conversation status" });

    const handoff = await within(chips).findByRole("link", { name: "Handed off to a person" });
    expect(handoff.getAttribute("href")).toBe(`/workspace/${WS}/decisions/dec_handoff`);
    const run = within(chips).getByRole("link", { name: "Orçamento: running" });
    expect(run.getAttribute("href")).toBe(`/workspace/${WS}/processes/prc_intake/runs/run_intake_1`);
    const sectorLink = within(chips).getByRole("link", { name: "Sector: Vendas" });
    expect(sectorLink.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    expect(within(chips).queryByText("No sector · auto-reply paused") === null).toBe(true);

    // Another conversation, on an unbound bridge: auto-reply paused, and Camila's handoff is not its own.
    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    await screen.findByText("Studio Maré", { selector: "h2" });
    const other = await screen.findByRole("list", { name: "Conversation status" });
    expect(within(other).getByText("No sector · auto-reply paused")).toBeDefined();
    expect(within(other).queryByText("Handed off to a person") === null).toBe(true);
    expect(within(other).queryByText("Sector: Vendas") === null).toBe(true);
  });

  test("a paused or archived sector reads as stopped, with its name", async () => {
    const { server } = withDeskRuntime();
    conv(server, "conv_wa_1").runtime = runtime({
      sectorId: "sec_old",
      sectorName: "Antigo",
      autoReplyStop: "sector_archived",
    });
    conv(server, "conv_ig_1").runtime = runtime({
      sectorId: "sec_ops",
      sectorName: "Operações",
      autoReplyStop: "sector_paused",
    });
    const app = await renderApp({
      path: `${DESK}/conv_wa_1`,
      signedInAs: "usr_ana",
      server,
      languages: ["pt-BR"],
    });
    const chips = await screen.findByRole("list", { name: "Situação da conversa" });
    expect(
      within(chips).getByRole("link", { name: "Setor arquivado: Antigo · resposta automática parada" }),
    ).toBeDefined();
    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    await screen.findByText("Studio Maré", { selector: "h2" });
    const other = await screen.findByRole("list", { name: "Situação da conversa" });
    expect(
      await within(other).findByRole("link", {
        name: "Setor pausado: Operações · resposta automática parada",
      }),
    ).toBeDefined();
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

  test("a rebase keeps what this admin changed and takes the rest from the newer bridge", () => {
    const opened = base();
    const live = {
      ...opened,
      version: opened.version + 1,
      intakeProcessId: null,
      deskConfig: { tools: [], debounceMs: 3000 },
    } as T.DeskBridge;
    const mine: DeskRuntimeForm = { ...formOf(opened), debounceMs: 5000 };
    expect(rebaseForm(opened, live, mine)).toEqual({ ...formOf(live), debounceMs: 5000 });
    // A sector this admin chose keeps the process they chose with it.
    const moved: DeskRuntimeForm = { ...formOf(opened), sectorId: "sec_ops", intakeProcessId: "prc_ops" };
    expect(rebaseForm(opened, live, moved)).toMatchObject({
      sectorId: "sec_ops",
      intakeProcessId: "prc_ops",
    });
  });

  test("a Base grant holds only with views and columns the Base still offers, and a searchable one", () => {
    const catalog = BASE_DETAIL.base_catalog;
    const st = (viewIds: string[], columns: string[]) =>
      baseGrantStatus(
        { databaseId: "base_catalog", viewIds, columns },
        { base: catalog, pending: false, failed: false },
      );
    expect(st(["view_public"], ["p_name"])).toBe("ok");
    expect(st(["view_public"], ["p_price"])).toBe("needs_text");
    expect(st(["view_public"], [])).toBe("incomplete");
    expect(st(["view_gone"], ["p_name"])).toBe("stale");
    expect(st(["view_public"], ["p_supplier", "p_name"])).toBe("stale");
    expect(
      baseGrantStatus(
        { databaseId: "x", viewIds: [], columns: [] },
        { base: undefined, pending: false, failed: true },
      ),
    ).toBe("failed");
  });

  test("the compiled FAQ splits at its pages' headings only", () => {
    expect(faqEntries("## A\n\nfirst line\n## sub\nsecond\n\n## B\n\n", ["A", "B"])).toEqual([
      { title: "A", snippet: "first line ## sub second" },
      { title: "B", snippet: "" },
    ]);
    expect(
      faqEntries("## A\n\none\n\n## Sub\n\ntwo\n\n## B\n\nthree", ["A", "B"])?.map((e) => e.snippet),
    ).toEqual(["one ## Sub two", "three"]);
    expect(faqEntries("## A\n\none", ["Z"])).toBeNull();
    expect(faqEntries("", [])).toEqual([]);
    expect(faqTitles(WIKI_PAGES, "sec_sales")).toEqual(["Prazos de entrega", "Formas de pagamento"]);
  });
});
