import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type * as T from "@vanr/contract";
import type { FakeServer } from "../../../dev/fake-server.ts";
import { newServer, renderApp } from "../../../test/app.tsx";
import {
  baseGrantStatus,
  type DeskRuntimeForm,
  faqEntries,
  formOf,
  patchOf,
  problemsOf,
  rebaseForm,
  rebaseFormWithConflicts,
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
  executionProfile: {},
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

const faqPage = (id: string, title: string, body: string): T.DeskFaqPage => ({ id, title, body });
const calendar = (
  id: string,
  name: string,
  ownerUserId: string,
  ownerName: string,
): T.DeskSectorCalendar => ({
  id,
  name,
  ownerUserId,
  ownerName,
});
const RESOURCES: Record<string, Omit<T.DeskSectorResources, "sectorId">> = {
  sec_sales: {
    faq: {
      compiledAt: AT,
      pages: [
        faqPage(
          "kp_1",
          "Prazos de entrega",
          "Entregamos em 5 dias úteis.\n\n## Formas de pagamento\n\nSó na retirada.",
        ),
        faqPage("kp_2", "Formas de pagamento", "Pix, boleto e cartão."),
      ],
    },
    calendars: [
      calendar("cal_team", "Agenda do time", "usr_jonas", "Jonas Lind"),
      calendar("cal_owner", "Agenda da Ana", "usr_ana", "Ana Beatriz Souza"),
    ],
    reachableBaseIds: ["base_catalog", "base_prices"],
  },
  sec_ops: {
    faq: { compiledAt: AT, pages: [] },
    calendars: [calendar("cal_iris", "Agenda da Iris", "usr_iris", "Iris Prado")],
    reachableBaseIds: ["base_prices"],
  },
};

const summary = (id: string, title: string, kind: "database" | "linked", tableId: string | null) => ({
  id,
  createdBy: actor,
  icon: null,
  kind,
  page: null,
  rowCount: 3,
  sectorId: null,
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
      const reach = /^\/desk\/sectors\/([^/]+)\/resources$/.exec(path);
      if (reach) {
        const found = RESOURCES[reach[1] ?? ""];
        return found
          ? json({ sectorId: reach[1], ...found })
          : Response.json({ error: { code: "not_found", message: "Sector not found" } }, { status: 404 });
      }
      if (path === "/bases") return json({ bases: BASES });
      const base = /^\/bases\/([^/]+)$/.exec(path);
      if (base) {
        const found = BASE_DETAIL[base[1] ?? ""];
        return found
          ? json(found)
          : Response.json({ error: { code: "not_found", message: "Base not found" } }, { status: 404 });
      }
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

type App = Awaited<ReturnType<typeof renderApp>>;
const PART = {
  speaks: "How it speaks",
  sector: "Which sector answers",
  may: "What it may do without asking",
  limits: "Limits",
} as const;
const starts = (text: string) => new RegExp(`^${text.replace(/[()]/g, "\\$&")}`);

async function bridgeGroup(app: App, label: string) {
  const open = screen.queryByRole("group", { name: label });
  if (open !== null) return open;
  const list = await screen.findByRole("region", { name: "Desk bridges" });
  await app.user.click(within(list).getByRole("link", { name: starts(label) }));
  return screen.findByRole("group", { name: label });
}

async function openPart(app: App, label: string, part: keyof typeof PART) {
  const group = await bridgeGroup(app, label);
  await app.user.click(within(group).getByRole("link", { name: starts(PART[part]) }));
  return screen.findByRole("dialog", { name: PART[part] });
}

async function pick(app: App, dialog: HTMLElement, row: string, option: string) {
  await app.user.click(within(dialog).getByRole("button", { name: starts(row) }));
  await app.user.click(await within(dialog).findByRole("button", { name: starts(option) }));
}

const absent = (el: HTMLElement | null) => expect(el === null).toBe(true);

describe("Settings -> Bridges: desk runtime", () => {
  test("an unbound bridge says auto-reply is paused until it is bound to a sector and an intake process", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_cloud").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const list = await screen.findByRole("region", { name: "Desk bridges" });
    expect(
      within(list).getByRole("link", {
        name: /^WhatsApp Comercial\s*Receives messages; no sector answers them yet/,
      }),
    ).toBeDefined();
    expect(
      await within(list).findByRole("link", { name: /^WhatsApp Suporte Oficial\s*Answering customers/ }),
    ).toBeDefined();
    const comercial = await bridgeGroup(app, "WhatsApp Comercial");
    expect(within(comercial).getByRole("link", { name: /^Which sector answers\s*None yet/ })).toBeDefined();

    const dialog = await openPart(app, "WhatsApp Comercial", "sector");
    expect(
      within(dialog).getByText(/Auto-reply stays paused until this bridge answers for a sector/),
    ).toBeDefined();
    expect(
      within(dialog)
        .getByRole("button", { name: starts("Intake process") })
        .hasAttribute("disabled"),
    ).toBe(true);
    absent(within(dialog).queryByText("Official FAQ"));

    await app.user.click(within(dialog).getByRole("button", { name: starts("No sector") }));
    absent(within(dialog).queryByRole("button", { name: starts("Antigo") }));
    await app.user.click(within(dialog).getByRole("button", { name: starts("Vendas") }));
    await waitFor(() => absent(within(dialog).queryByText(/Auto-reply stays paused/)));

    const faq = await within(dialog).findByRole("list", { name: "FAQ pages" });
    expect(within(dialog).getByText(/2 pages/)).toBeDefined();
    expect(within(faq).getByText("Prazos de entrega")).toBeDefined();
    expect(
      within(faq).getByText("Entregamos em 5 dias úteis. ## Formas de pagamento Só na retirada."),
    ).toBeDefined();
    expect(within(faq).getAllByText("Formas de pagamento")).toHaveLength(1);
    expect(within(faq).getByText("Pix, boleto e cartão.")).toBeDefined();
    expect(within(dialog).getByRole("link", { name: "Open the wiki" }).getAttribute("href")).toBe(
      `/workspace/${WS}/wiki`,
    );

    const intake = within(dialog).getByRole("button", { name: starts("Intake process") });
    await waitFor(() => expect(intake.hasAttribute("disabled")).toBe(false));
    await app.user.click(intake);
    absent(within(dialog).queryByRole("button", { name: starts("Pedido antigo") }));
    await app.user.click(within(dialog).getByRole("button", { name: starts("Orçamento") }));

    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Customer service settings saved.")).toBeDefined();
    expect(patches).toEqual([
      { bridgeId: "brg_wa_uazapi", body: { sectorId: "sec_sales", intakeProcessId: "prc_intake" } },
    ]);
    await waitFor(() =>
      expect(within(comercial).getByRole("link", { name: /^Which sector answers\s*Vendas/ })).toBeDefined(),
    );
    expect(within(comercial).getByText("Receives messages; your team answers them")).toBeDefined();
  });

  test("a paused sector warns, an empty FAQ points to the wiki, and switching sector drops the intake process", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), { sectorId: "sec_sales", intakeProcessId: "prc_intake" });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "sector");

    await pick(app, dialog, "Vendas", "Operações (paused)");
    expect(
      await within(dialog).findByText(
        "Operações is paused, so this bridge won't reply on its own until it resumes.",
      ),
    ).toBeDefined();
    expect(await within(dialog).findByText("No official FAQ yet")).toBeDefined();
    expect(within(dialog).getByRole("link", { name: "Open the wiki" })).toBeDefined();
    expect(within(dialog).getByRole("button", { name: starts("Intake process") }).textContent).toContain(
      "No intake process",
    );

    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({ sectorId: "sec_ops", intakeProcessId: null });
  });

  test("the outbound persona needs a name before a signature or tone, and saves only what changed", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "speaks");
    const save = within(dialog).getByRole("button", { name: "Save" });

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
    const group = await bridgeGroup(app, "WhatsApp Comercial");
    await waitFor(() =>
      expect(
        within(group).getByRole("link", { name: /^How it speaks\s*Atendimento Birchwood/ }),
      ).toBeDefined(),
    );
  });

  test("grants specific Base views and columns and calendar free/busy only, never derived columns", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { bases: [{ databaseId: "base_prices", viewIds: ["view_prices"], columns: ["q_item"] }] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const save = within(dialog).getByRole("button", { name: "Save" });

    await app.user.click(within(dialog).getByRole("button", { name: "Grant a Base" }));
    absent(screen.queryByRole("menuitem", { name: "Visão ligada" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Catálogo" }));
    expect(save.hasAttribute("disabled")).toBe(true);

    const views = await within(dialog).findByRole("list", { name: "Catálogo: views it reads" });
    const columns = within(dialog).getByRole("group", { name: "Catálogo: columns it reads" });
    absent(within(columns).queryByRole("switch", { name: "Fornecedor" }));
    await app.user.click(within(views).getByRole("switch", { name: "Público" }));
    await app.user.click(within(columns).getByRole("switch", { name: "Preço" }));
    expect(
      within(dialog).getByText("Include a text column so the bridge can search this Base."),
    ).toBeDefined();
    await app.user.click(within(columns).getByRole("switch", { name: "Produto" }));
    absent(within(dialog).queryByText("Include a text column so the bridge can search this Base."));

    await app.user.click(within(dialog).getByRole("button", { name: "Remove Preços" }));
    await app.user.click(within(dialog).getByRole("switch", { name: "Agenda do time" }));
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

  test("only customer-service tools can be switched on, and the wait before replying keeps to the server's bounds", async () => {
    const { server, patches } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    let dialog = await openPart(app, "WhatsApp Comercial", "may");

    const tools = within(dialog).getByRole("list", { name: "Actions" });
    expect(
      within(tools)
        .getAllByRole("switch")
        .map((s) => s.getAttribute("aria-checked")),
    ).toEqual(["false", "false", "false", "true", "false"]);
    expect(within(tools).getByRole("switch", { name: "Hand off to a person" }).hasAttribute("disabled")).toBe(
      true,
    );
    await app.user.click(within(tools).getByRole("switch", { name: "Search the catalog" }));
    expect(within(tools).getByText("Grant a Base for this tool to work.")).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      deskConfig: { bases: [], calendarAvailability: null, tools: ["catalog_search"] },
    });
    const group = await bridgeGroup(app, "WhatsApp Comercial");
    await waitFor(() =>
      expect(
        within(group).getByRole("link", { name: /^What it may do without asking\s*2 actions/ }),
      ).toBeDefined(),
    );

    dialog = await openPart(app, "WhatsApp Comercial", "limits");
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(
      within(dialog).getByRole("button", { name: starts("Wait before replying") }).textContent,
    ).toContain("Default (1.5 s)");
    await app.user.click(within(dialog).getByRole("button", { name: starts("Advanced") }));
    const ms = within(dialog).getByRole("spinbutton", { name: "Wait (milliseconds)" });
    await app.user.clear(ms);
    await app.user.type(ms, "70000");
    expect(within(dialog).getByText("Enter a whole number of milliseconds from 0 to 60000.")).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.clear(ms);
    await app.user.type(ms, "2500");
    expect(save.hasAttribute("disabled")).toBe(false);

    await app.user.click(save);
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.body).toEqual({
      deskConfig: { bases: [], calendarAvailability: null, debounceMs: 2500, tools: ["catalog_search"] },
    });
  });

  test("the bridge picks its own reply model or leaves it to the sector, and a saved one survives other edits", async () => {
    const { server, patches } = withDeskRuntime();
    const wa = bridge(server, "brg_wa_uazapi");
    wa.sectorId = "sec_sales";
    wa.deskConfig = { model: "claude-haiku-5-5" };
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    let dialog = await openPart(app, "WhatsApp Comercial", "limits");
    expect(within(dialog).getByRole("button", { name: starts("Reply model") }).textContent).toContain(
      "Claude Haiku 5.5",
    );
    // Another setting changes: the model goes back with the rest of the config, never cleared.
    await pick(app, dialog, "Wait before replying", "3 s");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.model).toBe("claude-haiku-5-5");
    const group = await bridgeGroup(app, "WhatsApp Comercial");
    await waitFor(() =>
      expect(within(group).getByRole("link", { name: /^Limits\s*Waits 3 s/ })).toBeDefined(),
    );

    dialog = await openPart(app, "WhatsApp Comercial", "limits");
    await pick(app, dialog, "Reply model", "The sector's model");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.body.deskConfig).toEqual({
      bases: [],
      calendarAvailability: null,
      debounceMs: 3000,
      tools: [],
    });
  });

  test("pt-BR: the bridges and their parts speak Portuguese", async () => {
    const { server } = withDeskRuntime();
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server, languages: ["pt-BR"] });
    const list = await screen.findByRole("region", { name: "Pontes de atendimento" });
    expect(
      within(list).getByRole("link", {
        name: /^WhatsApp Suporte Oficial\s*Vai responder sozinha quando um setor for vinculado/,
      }),
    ).toBeDefined();
    expect(
      within(list)
        .getByRole("switch", { name: "Facebook Birchwood Labs ligada" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    await app.user.click(within(list).getByRole("link", { name: /^WhatsApp Comercial/ }));
    const group = await screen.findByRole("group", { name: "WhatsApp Comercial" });
    expect(within(group).getByRole("link", { name: /^Qual setor responde\s*Nenhum ainda/ })).toBeDefined();
    await app.user.click(within(group).getByRole("link", { name: /^Qual setor responde/ }));
    let dialog = await screen.findByRole("dialog", { name: "Qual setor responde" });
    expect(within(dialog).getByRole("button", { name: /^Nenhum setor/ })).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Cancelar" }));

    await app.user.click(within(group).getByRole("link", { name: /^O que pode fazer sem perguntar/ }));
    dialog = await screen.findByRole("dialog", { name: "O que pode fazer sem perguntar" });
    expect(within(dialog).getByRole("button", { name: "Salvar" })).toBeDefined();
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
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const opened = bridge(server, "brg_wa_uazapi").version;

    Object.assign(bridge(server, "brg_wa_uazapi"), {
      deskConfig: { calendarAvailability: null, tools: [] },
      version: opened + 1,
    });
    await app.user.click(within(dialog).getByRole("switch", { name: "Save lead details" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await screen.findAllByText("Someone else changed this bridge")).length).toBeGreaterThan(0);
    expect(patches).toEqual([]);

    const review = await within(dialog).findByRole("button", { name: "Review the latest settings" });
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.click(review);
    expect(
      (await within(dialog).findByRole("switch", { name: "Agenda do time" })).getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      within(dialog).getByRole("switch", { name: "Check availability" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      within(dialog).getByRole("switch", { name: "Save lead details" }).getAttribute("aria-checked"),
    ).toBe("true");
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({
      deskConfig: { bases: [], calendarAvailability: null, tools: ["save_lead_field"] },
    });
    expect(versions).toEqual([opened + 1]);
  });

  test("reviewing stale settings blocks Save on a widening Base view/column conflict until explicitly resolved", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: {
        bases: [{ databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_name"] }],
      },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const opened = bridge(server, "brg_wa_uazapi").version;

    Object.assign(bridge(server, "brg_wa_uazapi"), {
      deskConfig: {
        bases: [
          {
            databaseId: "base_catalog",
            viewIds: ["view_public", "view_internal"],
            columns: ["p_name"],
          },
        ],
      },
      version: opened + 1,
    });
    const columns = await within(dialog).findByRole("group", { name: "Catálogo: columns it reads" });
    await app.user.click(within(columns).getByRole("switch", { name: "Preço" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    const review = await within(dialog).findByRole("button", { name: "Review the latest settings" });
    await app.user.click(review);

    expect(await within(dialog).findByText("Review concurrent Base grant changes")).toBeDefined();
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(patches).toEqual([]);

    await app.user.click(within(dialog).getByRole("button", { name: "Keep latest grant" }));
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
  });

  test("an unresolved Base conflict survives a second stale review and clears when the admin edits that Base", async () => {
    const { server } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: {
        bases: [{ databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_name"] }],
      },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const opened = bridge(server, "brg_wa_uazapi").version;
    const columnsGroup = () => within(dialog).findByRole("group", { name: "Catálogo: columns it reads" });

    Object.assign(bridge(server, "brg_wa_uazapi"), {
      deskConfig: {
        bases: [
          {
            databaseId: "base_catalog",
            viewIds: ["view_public", "view_internal"],
            columns: ["p_name"],
          },
        ],
      },
      version: opened + 1,
    });
    await app.user.click(within(await columnsGroup()).getByRole("switch", { name: "Preço" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await app.user.click(await within(dialog).findByRole("button", { name: "Review the latest settings" }));
    expect(await within(dialog).findByText("Review concurrent Base grant changes")).toBeDefined();

    await act(async () => {
      Object.assign(bridge(server, "brg_wa_uazapi"), {
        deskConfig: {
          bases: [
            {
              databaseId: "base_catalog",
              viewIds: ["view_public", "view_internal"],
              columns: ["p_name"],
            },
          ],
          debounceMs: 5000,
        },
        version: opened + 2,
      });
      server.emit(WS, { type: "desk.bridge_updated", bridgeId: "brg_wa_uazapi" });
    });
    await app.user.click(await within(dialog).findByRole("button", { name: "Review the latest settings" }));

    // The unresolved Base conflict must still block Save after the second review.
    expect(within(dialog).getByText("Review concurrent Base grant changes")).toBeDefined();
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    await app.user.click(within(await columnsGroup()).getByRole("switch", { name: "Preço" }));
    await waitFor(() => absent(within(dialog).queryByText("Review concurrent Base grant changes")));
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
  });

  test("reviewing stale settings disables Save when merged calendars exceed the 10-calendar limit", async () => {
    const { server, patches } = withDeskRuntime();
    const nine = Array.from({ length: 9 }, (_, i) => `cal_ext_${i + 1}`);
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { calendarAvailability: { calendarIds: nine } },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const opened = bridge(server, "brg_wa_uazapi").version;

    Object.assign(bridge(server, "brg_wa_uazapi"), {
      deskConfig: { calendarAvailability: { calendarIds: [...nine, "cal_owner"] } },
      version: opened + 1,
    });
    await app.user.click(await within(dialog).findByRole("switch", { name: "Agenda do time" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await app.user.click(await within(dialog).findByRole("button", { name: "Review the latest settings" }));

    expect(
      await within(dialog).findByText(
        "A bridge can grant at most 10 calendars. Switch off extra calendars before saving.",
      ),
    ).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    expect(patches).toEqual([]);
  });

  test("nothing can be edited while a save is on its way, so what it sends is what the form showed", async () => {
    const { server, patches, gate } = withDeskRuntime();
    bridge(server, "brg_wa_uazapi").sectorId = "sec_sales";
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "speaks");
    const name = within(dialog).getByLabelText("Name customers see") as HTMLInputElement;
    await app.user.type(name, "First");
    let release = () => {};
    gate.hold = new Promise<void>((r) => {
      release = r;
    });
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(name.closest("fieldset")?.disabled).toBe(true));
    await app.user.type(name, " Second");
    expect(name.value).toBe("First");
    gate.hold = null;
    release();
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body).toEqual({ outboundPersona: { name: "First", signature: null, tone: null } });
  });

  test("a granted calendar the sector can't read (someone outside it, or one deleted) shows on and can be removed", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      deskConfig: { calendarAvailability: { calendarIds: ["cal_team", "cal_colleague"] } },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const other = await within(dialog).findByRole("switch", { name: "Calendar outside this sector" });
    expect(other.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByText("cal_colleague")).toBeDefined();
    expect(within(dialog).getByText(/A calendar outside this sector can't be read/)).toBeDefined();
    await app.user.click(other);
    absent(within(dialog).queryByRole("switch", { name: "Calendar outside this sector" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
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
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const views = await within(dialog).findByRole("list", { name: "Catálogo: views it reads" });
    const columns = within(dialog).getByRole("group", { name: "Catálogo: columns it reads" });
    expect(within(views).getByRole("switch", { name: "Removed view" })).toBeDefined();
    expect(
      within(columns).getByRole("switch", { name: "Fornecedor (computed, can't be granted)" }),
    ).toBeDefined();
    expect(within(columns).getByRole("switch", { name: "Removed column" })).toBeDefined();
    expect(
      within(dialog).getByText(
        "Some granted views or columns no longer exist or can't be granted anymore. Remove them to save.",
      ),
    ).toBeDefined();

    const save = within(dialog).getByRole("button", { name: "Save" });
    const tools = within(dialog).getByRole("list", { name: "Actions" });
    await app.user.click(within(tools).getByRole("switch", { name: "Search the catalog" }));
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByText("Fix the granted Bases before saving.")).toBeDefined();

    await app.user.click(within(views).getByRole("switch", { name: "Removed view" }));
    await app.user.click(
      within(columns).getByRole("switch", { name: "Fornecedor (computed, can't be granted)" }),
    );
    await app.user.click(within(columns).getByRole("switch", { name: "Removed column" }));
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
    const dialog = await openPart(app, "WhatsApp Comercial", "may");
    const save = within(dialog).getByRole("button", { name: "Save" });
    const gone = await within(dialog).findByRole("group", { name: "base_gone" });
    expect(
      await within(gone).findByText(
        "This Base could not be loaded. Retry, or remove it to save other changes.",
      ),
    ).toBeDefined();
    await app.user.click(within(gone).getByRole("button", { name: "Remove base_gone" }));

    await app.user.click(within(dialog).getByRole("button", { name: "Grant a Base" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Catálogo" }));
    const views = await within(dialog).findByRole("list", { name: "Catálogo: views it reads" });
    const columns = within(dialog).getByRole("group", { name: "Catálogo: columns it reads" });
    await app.user.click(within(views).getByRole("switch", { name: "Público" }));
    await app.user.click(within(columns).getByRole("switch", { name: "Preço" }));
    expect(
      within(dialog).getByText("Include a text column so the bridge can search this Base."),
    ).toBeDefined();
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.click(within(columns).getByRole("switch", { name: "Produto" }));
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    await app.user.click(save);
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.bases).toEqual([
      { databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_price", "p_name"] },
    ]);
  });

  test("an admin outside the sector can grant a member's calendar, and what the sector can't reach says so", async () => {
    const { server, patches } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_ops",
      deskConfig: {
        bases: [{ databaseId: "base_catalog", viewIds: ["view_public"], columns: ["p_name"] }],
        calendarAvailability: { calendarIds: ["cal_team"] },
      },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    let dialog = await openPart(app, "WhatsApp Comercial", "may");
    expect(
      within(dialog).getByText(/reads a Base only if it belongs to the bound sector or is granted to it/),
    ).toBeDefined();
    expect(
      await within(dialog).findByText(
        "Not granted to Operações: the bridge won't read this Base until Operações owns it or is granted it.",
      ),
    ).toBeDefined();
    expect(await within(dialog).findByRole("switch", { name: "Agenda da Iris" })).toBeDefined();
    expect(within(dialog).getByText("Iris Prado's calendar")).toBeDefined();
    expect(
      within(dialog)
        .getByRole("switch", { name: "Calendar outside this sector" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await app.user.click(within(dialog).getByRole("switch", { name: "Agenda da Iris" }));
    await app.user.click(within(dialog).getByRole("switch", { name: "Check availability" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Customer service settings saved.");
    expect(patches[0]?.body.deskConfig?.calendarAvailability).toEqual({
      calendarIds: ["cal_team", "cal_iris"],
    });

    const group = await bridgeGroup(app, "WhatsApp Comercial");
    await waitFor(() =>
      expect(
        within(group).getByRole("link", { name: /^What it may do without asking\s*2 actions/ }),
      ).toBeDefined(),
    );
    dialog = await openPart(app, "WhatsApp Comercial", "sector");
    await pick(app, dialog, "Operações", "Vendas");
    await app.user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.body).toEqual({ sectorId: "sec_sales", intakeProcessId: null });
    await waitFor(() =>
      expect(within(group).getByRole("link", { name: /^Which sector answers\s*Vendas/ })).toBeDefined(),
    );
    dialog = await openPart(app, "WhatsApp Comercial", "may");
    expect(
      (await within(dialog).findByRole("switch", { name: "Agenda do time" })).getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(dialog).getByText("Your calendar")).toBeDefined();
    absent(within(dialog).queryByText(/Not granted to/));
  });

  test("only active processes can be chosen for intake, and a paused one already bound says it won't start", async () => {
    const { server } = withDeskRuntime();
    Object.assign(bridge(server, "brg_wa_uazapi"), {
      sectorId: "sec_sales",
      intakeProcessId: "prc_paused",
      deskConfig: { tools: ["trigger_sector_process"] },
    });
    const app = await renderApp({ path: BRIDGES, signedInAs: "usr_jonas", server });
    let dialog = await openPart(app, "WhatsApp Comercial", "may");
    expect(
      await within(dialog).findByText("The intake process isn't active, so this tool can't start it."),
    ).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    dialog = await openPart(app, "WhatsApp Comercial", "sector");
    expect(
      await within(dialog).findByText(
        "Cadastro pausado is paused, so the bridge can't start it. Choose an active process.",
      ),
    ).toBeDefined();
    await app.user.click(within(dialog).getByRole("button", { name: starts("Intake process") }));
    const stuck = within(dialog).getByRole("button", { name: starts("Cadastro pausado (paused)") });
    expect(stuck.hasAttribute("disabled")).toBe(true);
    absent(within(dialog).queryByRole("button", { name: starts("Rascunho de cadastro") }));
    await app.user.click(within(dialog).getByRole("button", { name: starts("Orçamento") }));
    await waitFor(() => absent(within(dialog).queryByText(/so the bridge can't start it/)));
  });
});

describe("Desk conversation status", () => {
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

  test("say the open handoff and the run started from the conversation, and the details name the sector, each linking to its page", async () => {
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
    expect(within(chips).queryByText("No sector · auto-reply paused") === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Details" }));
    const details = await screen.findByRole("dialog", { name: "Conversation details" });
    expect(within(details).getByRole("heading", { name: "Vendas" })).toBeDefined();
    const sectorLink = within(details).getByRole("link", { name: /Vendas/ });
    expect(sectorLink.getAttribute("href")).toBe(`/workspace/${WS}/sectors/sec_sales`);
    await app.user.keyboard("{Escape}");

    await app.user.click(screen.getByRole("link", { name: /Studio Maré/ }));
    await screen.findByText("Studio Maré", { selector: "h2" });
    const other = await screen.findByRole("list", { name: "Conversation status" });
    expect(within(other).getByText("No sector · auto-reply paused")).toBeDefined();
    expect(within(other).queryByText("Handed off to a person") === null).toBe(true);
  });

  test("open and resolved decisions link to their pages, each one once", async () => {
    const { server } = withDeskRuntime();
    conv(server, "conv_wa_1").runtime = runtime({
      sectorId: "sec_sales",
      sectorName: "Vendas",
      handoffDecisionId: "dec_handoff",
      gapDecisionId: "dec_gap",
      decisions: [
        { id: "dec_handoff", kind: "desk_handoff", status: "pending", title: "Invoice" },
        { id: "dec_gap", kind: "knowledge_gap", status: "pending", title: "Sundays" },
        { id: "dec_old_handoff", kind: "desk_handoff", status: "resolved", title: "Refund" },
        { id: "dec_old_gap", kind: "knowledge_gap", status: "resolved", title: "Parking" },
        { id: "dec_dismissed", kind: "knowledge_gap", status: "dismissed", title: "Spam" },
      ],
    });
    await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    const chips = await screen.findByRole("list", { name: "Conversation status" });
    const links = within(chips)
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href"), link.closest("li")?.dataset.tone]);
    expect(links).toEqual([
      ["Handed off to a person", `/workspace/${WS}/decisions/dec_handoff`, "decision"],
      ["Open knowledge gap", `/workspace/${WS}/decisions/dec_gap`, "decision"],
      ["Resolved handoff: Refund", `/workspace/${WS}/decisions/dec_old_handoff`, undefined],
      ["Resolved knowledge gap: Parking", `/workspace/${WS}/decisions/dec_old_gap`, undefined],
    ]);
  });

  test("pausing the sector or rebinding the bridge updates an open conversation's status without a new message", async () => {
    const { server } = withDeskRuntime();
    const c = conv(server, "conv_wa_1");
    c.runtime = runtime({ sectorId: "sec_sales", sectorName: "Vendas" });
    await renderApp({ path: `${DESK}/conv_wa_1`, signedInAs: "usr_ana", server });
    await screen.findByText("Camila Ferreira", { selector: "h2" });
    expect(screen.queryByRole("list", { name: "Conversation status" }) === null).toBe(true);

    await act(async () => {
      c.runtime = runtime({ sectorId: "sec_sales", sectorName: "Vendas", autoReplyStop: "sector_paused" });
      server.emit(WS, { type: "sector.updated", sectorId: "sec_sales" });
    });
    const status = await screen.findByRole("list", { name: "Conversation status" });
    expect(
      await within(status).findByRole("link", { name: "Sector paused: Vendas · auto-reply stopped" }),
    ).toBeDefined();

    await act(async () => {
      c.runtime = runtime({ autoReplyStop: "no_sector" });
      server.emit(WS, { type: "desk.bridge_updated", bridgeId: c.bridgeId });
    });
    expect(await screen.findByText("No sector · auto-reply paused")).toBeDefined();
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

  test("a reply model this admin picked survives a rebase onto newer settings", () => {
    const opened = base();
    const live = {
      ...opened,
      version: opened.version + 1,
      deskConfig: { tools: [], debounceMs: 3000 },
    } as T.DeskBridge;
    const mine: DeskRuntimeForm = { ...formOf(opened), model: "claude-opus-5-5" };
    expect(rebaseForm(opened, live, mine)).toEqual({ ...formOf(live), model: "claude-opus-5-5" });
  });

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

  test("a rebase applies only this admin's own additions and removals over the newer grants and tools", () => {
    const opened = {
      ...base(),
      deskConfig: {
        bases: [
          { databaseId: "prices", viewIds: ["v1", "v0"], columns: ["name"] },
          { databaseId: "customers", viewIds: ["v2"], columns: ["name", "phone"] },
        ],
        calendarAvailability: { calendarIds: ["cal_ana", "cal_bia"] },
        tools: ["catalog_search", "calendar_check"],
      },
    } as T.DeskBridge;
    const live = {
      ...opened,
      version: opened.version + 1,
      deskConfig: {
        bases: [{ databaseId: "prices", viewIds: ["v1", "v0", "v3"], columns: ["name"] }],
        calendarAvailability: { calendarIds: ["cal_bia"] },
        tools: ["calendar_check"],
      },
    } as T.DeskBridge;
    const was = formOf(opened);
    const mine: DeskRuntimeForm = {
      ...was,
      bases: [
        { databaseId: "prices", viewIds: ["v1"], columns: ["name"] },
        { databaseId: "customers", viewIds: ["v2"], columns: ["name", "phone"] },
        { databaseId: "orders", viewIds: ["v9"], columns: ["id"] },
      ],
      calendarIds: ["cal_ana", "cal_bia", "cal_me"],
      tools: ["catalog_search", "calendar_check", "save_lead_field"],
    };
    const merged = rebaseFormWithConflicts(opened, live, mine);
    expect(merged.baseConflicts).toEqual([]);
    expect(merged.form.bases).toEqual([
      { databaseId: "prices", viewIds: ["v1", "v3"], columns: ["name"] },
      { databaseId: "orders", viewIds: ["v9"], columns: ["id"] },
    ]);
    expect(merged.form.calendarIds).toEqual(["cal_bia", "cal_me"]);
    expect(merged.form.tools).toEqual(["calendar_check", "save_lead_field"]);
    // What Save then sends never names what the other admin revoked.
    const sent = JSON.stringify(patchOf(live, merged.form));
    for (const revoked of ["customers", "cal_ana", "catalog_search"]) expect(sent).not.toContain(revoked);
    expect(rebaseForm(opened, live, { ...was, bases: [] }).bases).toEqual([]);
  });

  test("concurrent Base edits introducing an unapproved view/column pair hold the Base for explicit review", () => {
    const opened = {
      ...base(),
      deskConfig: {
        bases: [{ databaseId: "prices", viewIds: ["v1"], columns: ["name"] }],
      },
    } as T.DeskBridge;
    const live = {
      ...opened,
      version: opened.version + 1,
      deskConfig: {
        bases: [{ databaseId: "prices", viewIds: ["v1", "v3"], columns: ["name"] }],
      },
    } as T.DeskBridge;
    const mine: DeskRuntimeForm = {
      ...formOf(opened),
      bases: [{ databaseId: "prices", viewIds: ["v1"], columns: ["name", "price"] }],
    };
    const result = rebaseFormWithConflicts(opened, live, mine);
    expect(result.baseConflicts).toEqual(["prices"]);
    expect(result.form.bases).toEqual([{ databaseId: "prices", viewIds: ["v1", "v3"], columns: ["name"] }]);
  });

  test("merged grants exceeding server limits report form problems and block Save", () => {
    const nineCalendars = Array.from({ length: 9 }, (_, i) => `cal_${i + 1}`);
    const opened = {
      ...base(),
      deskConfig: { calendarAvailability: { calendarIds: nineCalendars } },
    } as T.DeskBridge;
    const live = {
      ...opened,
      version: opened.version + 1,
      deskConfig: { calendarAvailability: { calendarIds: [...nineCalendars, "cal_10"] } },
    } as T.DeskBridge;
    const mine: DeskRuntimeForm = {
      ...formOf(opened),
      calendarIds: [...nineCalendars, "cal_11"],
    };
    const merged = rebaseForm(opened, live, mine);
    expect(merged.calendarIds).toHaveLength(11);
    expect(problemsOf(merged)).toContain("deskRuntime.grants.tooManyCalendars");

    const elevenBases = Array.from({ length: 11 }, (_, i) => ({
      databaseId: `base_${i + 1}`,
      viewIds: ["v1"],
      columns: ["c1"],
    }));
    expect(problemsOf({ ...formOf(opened), bases: elevenBases })).toContain(
      "deskRuntime.grants.tooManyBases",
    );
    expect(
      problemsOf({
        ...formOf(opened),
        bases: [
          {
            databaseId: "base_1",
            viewIds: Array.from({ length: 11 }, (_, i) => `v_${i + 1}`),
            columns: ["c1"],
          },
        ],
      }),
    ).toContain("deskRuntime.grants.tooManyViews");
    expect(
      problemsOf({
        ...formOf(opened),
        bases: [
          {
            databaseId: "base_1",
            viewIds: ["v1"],
            columns: Array.from({ length: 51 }, (_, i) => `c_${i + 1}`),
          },
        ],
      }),
    ).toContain("deskRuntime.grants.tooManyColumns");
  });

  test("the FAQ preview lists each compiled page with the start of its own body", () => {
    const long = "x".repeat(200);
    expect(
      faqEntries([
        { id: "kp_1", title: "Delivery", body: "Five days.\n\n## Returns\n\nAsk the courier." },
        { id: "kp_2", title: "Returns", body: "Thirty days." },
        { id: "kp_3", title: "Empty", body: "" },
        { id: "kp_4", title: "Long", body: long },
      ]),
    ).toEqual([
      { id: "kp_1", title: "Delivery", snippet: "Five days. ## Returns Ask the courier." },
      { id: "kp_2", title: "Returns", snippet: "Thirty days." },
      { id: "kp_3", title: "Empty", snippet: "" },
      { id: "kp_4", title: "Long", snippet: `${"x".repeat(140)}…` },
    ]);
  });

  test("editing only debounceMs preserves timezone, businessHours, processReplyTemplate and prefixTokenLimit", () => {
    const opened = {
      id: "br_1",
      platform: "whatsapp",
      provider: "uazapi",
      label: "Support",
      mailConnectionId: null,
      baseUrl: null,
      accountRef: null,
      audienceMode: "allowlist",
      allowlist: [],
      blocklist: [],
      autoReplyEnabled: true,
      enabled: true,
      sectorId: "sec_sales",
      intakeProcessId: null,
      outboundPersona: null,
      deskConfig: {
        debounceMs: 1_500,
        timezone: "America/Sao_Paulo",
        businessHours: {
          timezone: "America/Sao_Paulo",
          days: ["MO", "TU", "WE", "TH", "FR"],
          start: "09:00",
          end: "17:00",
        },
        processReplyTemplate: "Recebemos seu pedido.",
        handoffFallbackText: "Encaminhando para a equipe.",
        gapFallbackText: "Vou confirmar com a equipe.",
        prefixTokenLimit: 4_000,
        fallbackModels: [{ credentialId: "crd_fb_1", model: "claude-haiku-5-5" }],
        autoReplyDeadlineMinutes: 15,
      },
      destinationEpoch: 1,
      version: 1,
      webhookUrl: "https://example.com/hook",
      webhookSecretConfigured: true,
      verifyTokenConfigured: false,
      apiTokenConfigured: true,
      createdAt: AT,
      updatedAt: AT,
    } as T.DeskBridge;
    const mine: DeskRuntimeForm = { ...formOf(opened), debounceMs: 5_000 };
    const patch = patchOf(opened, mine);
    expect(patch.deskConfig).toMatchObject({
      debounceMs: 5_000,
      timezone: "America/Sao_Paulo",
      businessHours: {
        timezone: "America/Sao_Paulo",
        days: ["MO", "TU", "WE", "TH", "FR"],
        start: "09:00",
        end: "17:00",
      },
      processReplyTemplate: "Recebemos seu pedido.",
      handoffFallbackText: "Encaminhando para a equipe.",
      gapFallbackText: "Vou confirmar com a equipe.",
      prefixTokenLimit: 4_000,
      fallbackModels: [{ credentialId: "crd_fb_1", model: "claude-haiku-5-5" }],
      autoReplyDeadlineMinutes: 15,
    });
    const live = {
      ...opened,
      version: 2,
      deskConfig: { ...opened.deskConfig, prefixTokenLimit: 6_000 },
    } as T.DeskBridge;
    const rebased = rebaseForm(opened, live, mine);
    expect(rebased).toMatchObject({
      debounceMs: 5_000,
      timezone: "America/Sao_Paulo",
      processReplyTemplate: "Recebemos seu pedido.",
      handoffFallbackText: "Encaminhando para a equipe.",
      gapFallbackText: "Vou confirmar com a equipe.",
      prefixTokenLimit: 6_000,
      fallbackModels: [{ credentialId: "crd_fb_1", model: "claude-haiku-5-5" }],
      autoReplyDeadlineMinutes: 15,
    });
    expect(rebased.businessHours).toEqual(opened.deskConfig?.businessHours ?? null);
  });
});
