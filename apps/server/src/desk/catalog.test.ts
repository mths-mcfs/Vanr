import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DeskToolset } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, startTestServer } from "../../test/harness";
import { createDatabase } from "../bases/write";
import { BUSY_LIMIT } from "../calendar/calendar";
import {
  bindDeskRuntime,
  deskCalendarCheck,
  deskCatalogSearch,
  resetDeskRuntimeForTest,
  type Snapshot,
} from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import { parseCatalogNumber, searchCatalogSnapshot } from "./catalog";
import {
  type DeskCatalogProjectedColumn,
  type DeskCatalogProjectedEntry,
  type DeskCatalogSnapshot,
  DeskCatalogUnavailableError,
  loadDeskCatalogSnapshot,
} from "./catalog-projection";

const {
  calendarEntries,
  dbDatabases,
  dbTables,
  dbViews,
  externalBridges,
  outsideBusyTimes,
  outsideCalendars,
  sectorGrants,
  sectorMembers,
} = schema;

const signal = () => new AbortController().signal;

const baseColumns: readonly DeskCatalogProjectedColumn[] = [
  { id: "p_code", name: "Código", type: "text", searchable: true },
  { id: "p_title", name: "Título", type: "text", searchable: true },
  { id: "p_url", name: "URL", type: "url", searchable: true },
  { id: "p_type", name: "Tipo", type: "text", searchable: true },
  { id: "p_neighborhood", name: "Bairro", type: "text", searchable: true },
  { id: "p_price", name: "Preço", type: "number", searchable: false },
  { id: "p_rooms", name: "Quartos", type: "number", searchable: false },
  { id: "p_area", name: "Área", type: "number", searchable: false },
];

function entry(
  rowId: string,
  data: {
    code: string;
    title: string;
    url: string;
    type: string;
    neighborhood: string;
    price: number;
    rooms: number;
    area: number;
  },
  viewOrder: number,
): DeskCatalogProjectedEntry {
  return {
    databaseId: "db_1",
    rowId,
    columns: baseColumns,
    values: {
      Código: data.code,
      Título: data.title,
      URL: data.url,
      Tipo: data.type,
      Bairro: data.neighborhood,
      Preço: data.price,
      Quartos: data.rooms,
      Área: data.area,
    },
    searchableText: {
      Código: data.code,
      Título: data.title,
      URL: data.url,
      Tipo: data.type,
      Bairro: data.neighborhood,
    },
    viewOrder,
  };
}

function realEstateSnapshot(): DeskCatalogSnapshot {
  return {
    truncatedSource: false,
    entries: [
      entry(
        "r1",
        {
          code: "AP-104",
          title: "Apartamento São Paulo Jardins",
          url: "https://www.a4imov.com.br/imovel/AP-104",
          type: "Apartamento",
          neighborhood: "Jardins",
          price: 850_000,
          rooms: 3,
          area: 110,
        },
        0,
      ),
      entry(
        "r2",
        {
          code: "CA-104",
          title: "Casa Café Pinheiros",
          url: "https://a4imov.com.br/imovel/cafe-104",
          type: "Casa",
          neighborhood: "Pinheiros",
          price: 1_200_000,
          rooms: 4,
          area: 180,
        },
        1,
      ),
      entry(
        "r3",
        {
          code: "AP-205",
          title: "Apartamento Moema",
          url: "https://a4imov.com.br/imovel/ap-205",
          type: "Apartamento",
          neighborhood: "Moema",
          price: 480_000,
          rooms: 2,
          area: 72,
        },
        2,
      ),
      entry(
        "r4",
        {
          code: "AP-309",
          title: "Apartamento Vila Mariana",
          url: "https://a4imov.com.br/imovel/ap-309",
          type: "Apartamento",
          neighborhood: "Vila Mariana",
          price: 520_000,
          rooms: 3,
          area: 90,
        },
        3,
      ),
    ],
  };
}

describe("searchCatalogSnapshot", () => {
  test("matches double-slash URLs, accented paths, query strings and normalized codes as exact", () => {
    const snap = realEstateSnapshot();
    const urlRes = searchCatalogSnapshot(snap, {
      query: "https://a4imov.com.br//imovel/AP-104/?utm_source=whatsapp#fotos",
      limit: 5,
    });
    expect(urlRes.status).toBe("exact");
    expect(urlRes.items.map((i) => i.Código)).toEqual(["AP-104"]);
    expect(urlRes.normalizedQuery).toBe("a4imov.com.br/imovel/ap-104");

    const accentedUrlRes = searchCatalogSnapshot(snap, {
      query: "https://www.a4imov.com.br//imovel/café-104/",
      limit: 5,
    });
    expect(accentedUrlRes.status).toBe("exact");
    expect(accentedUrlRes.items.map((i) => i.Código)).toEqual(["CA-104"]);

    const bareUrlRes = searchCatalogSnapshot(snap, {
      query: "a4imov.com.br//imovel/ap-205/",
      limit: 5,
    });
    expect(bareUrlRes.status).toBe("exact");
    expect(bareUrlRes.items.map((i) => i.Código)).toEqual(["AP-205"]);

    for (const variant of ["ap104", "AP-104", "AP 104", "cod: ap-104", "ref AP-104"]) {
      const codeRes = searchCatalogSnapshot(snap, { query: variant, limit: 5 });
      expect(codeRes.status).toBe("exact");
      expect(codeRes.items.map((i) => i.Código)).toEqual(["AP-104"]);
    }

    const accentTitleRes = searchCatalogSnapshot(snap, { query: "casa cafe pinheiros", limit: 5 });
    expect(accentTitleRes.status).toBe("exact");
    expect(accentTitleRes.items.map((i) => i.Código)).toEqual(["CA-104"]);
  });

  test("does not fall back from a missing prefixed code to another item sharing the numeric suffix", () => {
    const snap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        entry(
          "r1",
          {
            code: "CA-104",
            title: "Casa Pinheiros",
            url: "https://x.com/imovel/CA-104",
            type: "Casa",
            neighborhood: "Pinheiros",
            price: 900_000,
            rooms: 4,
            area: 180,
          },
          0,
        ),
        entry(
          "r2",
          {
            code: "AP-205",
            title: "Apartamento Moema",
            url: "https://x.com/imovel/AP-205",
            type: "Apartamento",
            neighborhood: "Moema",
            price: 480_000,
            rooms: 2,
            area: 72,
          },
          1,
        ),
      ],
    };
    for (const q of ["AP-104", "ref AP-104", "https://x.com/imovel/AP-104"]) {
      expect(searchCatalogSnapshot(snap, { query: q, limit: 5 })).toMatchObject({
        status: "not_found",
        items: [],
        totalMatches: 0,
      });
    }
    const carSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_cars",
          rowId: "c1",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Fiat Uno 2020" },
          searchableText: { Name: "Fiat Uno 2020" },
          viewOrder: 0,
        },
      ],
    };
    expect(searchCatalogSnapshot(carSnap, { query: "gol 2020", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
      totalMatches: 0,
    });
  });

  test("preserves identifier query params in canonical URLs", () => {
    const snap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        entry(
          "r1",
          {
            code: "C1",
            title: "Item 104",
            url: "https://x.com/imovel?id=104",
            type: "Casa",
            neighborhood: "Centro",
            price: 100_000,
            rooms: 2,
            area: 60,
          },
          0,
        ),
        entry(
          "r2",
          {
            code: "C2",
            title: "Item 205",
            url: "https://x.com/imovel?id=205",
            type: "Casa",
            neighborhood: "Centro",
            price: 200_000,
            rooms: 3,
            area: 80,
          },
          1,
        ),
      ],
    };
    const hit = searchCatalogSnapshot(snap, {
      query: "https://x.com/imovel?id=205&utm_source=wa",
      limit: 5,
    });
    expect(hit.status).toBe("exact");
    expect(hit.items.map((i) => i.Código)).toEqual(["C2"]);

    expect(searchCatalogSnapshot(snap, { query: "https://x.com/imovel?id=999", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
    });

    const singleSnap = { ...snap, entries: [snap.entries[0] as DeskCatalogProjectedEntry] };
    expect(
      searchCatalogSnapshot(singleSnap, { query: "https://x.com/imovel?id=999", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [] });
  });

  test("finds ordinary product queries with numbers while keeping AP 999 not_found", () => {
    const products: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_p",
          rowId: "p1",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "TV Samsung 55 polegadas" },
          searchableText: { Name: "TV Samsung 55 polegadas" },
          viewOrder: 0,
        },
        {
          databaseId: "db_p",
          rowId: "p2",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Volkswagen Gol 1.6 2020" },
          searchableText: { Name: "Volkswagen Gol 1.6 2020" },
          viewOrder: 1,
        },
        {
          databaseId: "db_p",
          rowId: "p3",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Honda Civic 2020" },
          searchableText: { Name: "Honda Civic 2020" },
          viewOrder: 2,
        },
      ],
    };
    expect(searchCatalogSnapshot(products, { query: "tv 55", limit: 5 }).items.map((i) => i.Name)).toEqual([
      "TV Samsung 55 polegadas",
    ]);
    expect(searchCatalogSnapshot(products, { query: "gol 2020", limit: 5 }).items.map((i) => i.Name)).toEqual(
      ["Volkswagen Gol 1.6 2020"],
    );
    expect(searchCatalogSnapshot(products, { query: "2020", limit: 5 }).items).toHaveLength(2);
    expect(searchCatalogSnapshot(realEstateSnapshot(), { query: "AP 999", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
    });
  });

  test("returns ambiguous when multiple codes tie on bare numeric ref", () => {
    const res = searchCatalogSnapshot(realEstateSnapshot(), { query: "ref 104", limit: 5 });
    expect(res.status).toBe("ambiguous");
    expect(res.totalMatches).toBe(2);
    expect(res.items.map((i) => i.Código)).toEqual(["AP-104", "CA-104"]);
  });

  test("returns not_found for nonexistent URLs and codes instead of matching host tokens", () => {
    const snap = realEstateSnapshot();
    expect(
      searchCatalogSnapshot(snap, { query: "https://a4imov.com.br//imovel/999/?utm=wa", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [], totalMatches: 0 });
    expect(searchCatalogSnapshot(snap, { query: "AP-999", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
      totalMatches: 0,
    });
    expect(searchCatalogSnapshot(snap, { query: "ref 999", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
      totalMatches: 0,
    });
  });

  test("does not confuse room/area bounds with prices and ignores price per square meter", () => {
    const oneApt: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        entry(
          "r3",
          {
            code: "AP-205",
            title: "Apartamento Moema",
            url: "https://a4imov.com.br/imovel/ap-205",
            type: "Apartamento",
            neighborhood: "Moema",
            price: 480_000,
            rooms: 2,
            area: 72,
          },
          0,
        ),
      ],
    };
    expect(
      searchCatalogSnapshot(oneApt, { query: "apartamento ate 3 quartos", limit: 5 }).items.map(
        (i) => i.Código,
      ),
    ).toEqual(["AP-205"]);
    expect(
      searchCatalogSnapshot(oneApt, { query: "apartamento ate 100 m2", limit: 5 }).items.map((i) => i.Código),
    ).toEqual(["AP-205"]);
    expect(
      searchCatalogSnapshot(oneApt, { query: "apartamento no minimo 3 quartos", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [] });
    expect(
      searchCatalogSnapshot(oneApt, { query: "apartamento acima de 3 quartos", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [] });
    expect(searchCatalogSnapshot(oneApt, { query: "apartamento acima de 80 m²", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
    });

    const perSqmSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_m2",
          rowId: "x1",
          columns: [
            { id: "p_title", name: "Título", type: "text", searchable: true },
            { id: "p_pm2", name: "Preço m²", type: "number", searchable: false },
          ],
          values: { Título: "Cobertura Luxo", "Preço m²": 9_000 },
          searchableText: { Título: "Cobertura Luxo" },
          viewOrder: 0,
        },
      ],
    };
    expect(
      searchCatalogSnapshot(perSqmSnap, { query: "cobertura", limit: 5, filters: { maxPrice: 500_000 } }),
    ).toEqual({ status: "unavailable", items: [], reason: "filter_not_supported" });
    expect(
      searchCatalogSnapshot(perSqmSnap, { query: "cobertura", limit: 5, filters: { maxArea: 100 } }),
    ).toEqual({ status: "unavailable", items: [], reason: "filter_not_supported" });
  });

  test("does not misfire on prose containing id substrings, hashtags without digits or unit phrases", () => {
    const res = searchCatalogSnapshot(realEstateSnapshot(), {
      query: "apartamento ideal ate 500 mil #promocao",
      limit: 5,
    });
    expect(res.status).toBe("matches");
    expect(res.items.map((i) => i.Código)).toEqual(["AP-205"]);
  });

  test("applies explicit and implicit structured filters, handles text units and rejects unsupported filters", () => {
    const snap = realEstateSnapshot();
    const explicit = searchCatalogSnapshot(snap, {
      query: "apartamento",
      limit: 5,
      filters: { maxPrice: 600_000, minRooms: 3 },
    });
    expect(explicit.status).toBe("matches");
    expect(explicit.items.map((i) => i.Código)).toEqual(["AP-309"]);

    const implicit = searchCatalogSnapshot(snap, {
      query: "apartamento ate 500 mil 2 quartos",
      limit: 5,
    });
    expect(implicit.status).toBe("matches");
    expect(implicit.items.map((i) => i.Código)).toEqual(["AP-205"]);

    const textUnitsSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_txt",
          rowId: "t1",
          columns: [
            { id: "p_title", name: "Título", type: "text", searchable: true },
            { id: "p_price", name: "Preço", type: "text", searchable: true },
            { id: "p_rooms", name: "Quartos", type: "text", searchable: true },
            { id: "p_area", name: "Área", type: "text", searchable: true },
          ],
          values: { Título: "Studio Centro", Preço: "R$ 2.500/mês", Quartos: "2 quartos", Área: "72 m²" },
          searchableText: {
            Título: "Studio Centro",
            Preço: "R$ 2.500/mês",
            Quartos: "2 quartos",
            Área: "72 m²",
          },
          viewOrder: 0,
        },
      ],
    };
    const textHit = searchCatalogSnapshot(textUnitsSnap, {
      query: "studio",
      limit: 5,
      filters: { maxPrice: 3_000, minRooms: 2, maxArea: 80 },
    });
    expect(textHit.status).toBe("matches");
    expect(textHit.items).toHaveLength(1);
    expect(parseCatalogNumber("R$ 1.250.000,50", "price")).toBe(1_250_000.5);
    expect(parseCatalogNumber("R$ 2.500/mês", "price")).toBe(2_500);
    expect(parseCatalogNumber("72 m²", "area")).toBe(72);
    expect(parseCatalogNumber("2 quartos", "rooms")).toBe(2);
    expect(parseCatalogNumber("500 mil")).toBe(500_000);
    expect(parseCatalogNumber("1,5 milhão")).toBe(1_500_000);
  });

  test("ranks by lexical coverage and title bonus, truncates with totalMatches, and surfaces partial unavailability", () => {
    const snap = realEstateSnapshot();
    const ranked = searchCatalogSnapshot(snap, { query: "apartamento jardins", limit: 5 });
    expect(ranked.status).toBe("matches");
    expect(ranked.items[0]?.Código).toBe("AP-104");
    expect(ranked.items).toHaveLength(3);

    const truncated = searchCatalogSnapshot(snap, { query: "apartamento", limit: 2 });
    expect(truncated.status).toBe("truncated");
    expect(truncated.items).toHaveLength(2);
    expect(truncated.totalMatches).toBe(3);

    const cappedSource = searchCatalogSnapshot(
      { ...snap, truncatedSource: true },
      { query: "zzz", limit: 5 },
    );
    expect(cappedSource).toMatchObject({
      status: "truncated",
      items: [],
      totalMatches: 0,
      reason: "catalog_scan_limit",
    });

    const partialMiss = searchCatalogSnapshot(
      { ...snap, partialUnavailableReason: "grant_revoked" },
      { query: "inexistente", limit: 5 },
    );
    expect(partialMiss).toEqual({ status: "unavailable", items: [], reason: "grant_revoked" });

    const partialHit = searchCatalogSnapshot(
      { ...snap, partialUnavailableReason: "grant_revoked" },
      { query: "moema", limit: 5 },
    );
    expect(partialHit).toMatchObject({ status: "truncated", reason: "grant_revoked", totalMatches: 1 });

    const unavailable = searchCatalogSnapshot(
      { entries: [], truncatedSource: false, unavailableReason: "grant_revoked" },
      { query: "apartamento", limit: 5 },
    );
    expect(unavailable).toEqual({ status: "unavailable", items: [], reason: "grant_revoked" });
  });

  test("handles R2 regression cases: filler words, URL params/hash routes, separator numbers, ordinals and units", () => {
    const products: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_r2",
          rowId: "v1",
          columns: [
            { id: "p_name", name: "Name", type: "text", searchable: true },
            { id: "p_price", name: "Price", type: "number", searchable: false },
          ],
          values: { Name: "VW Gol 2020", Price: 50_000 },
          searchableText: { Name: "VW Gol 2020" },
          viewOrder: 0,
        },
        {
          databaseId: "db_r2",
          rowId: "v2",
          columns: [
            { id: "p_name", name: "Name", type: "text", searchable: true },
            { id: "p_price", name: "Price", type: "number", searchable: false },
          ],
          values: { Name: "TV Samsung 55", Price: 3_000 },
          searchableText: { Name: "TV Samsung 55" },
          viewOrder: 1,
        },
        {
          databaseId: "db_r2",
          rowId: "v3",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Apartamento AP-104" },
          searchableText: { Name: "Apartamento AP-104" },
          viewOrder: 2,
        },
        {
          databaseId: "db_r2",
          rowId: "v4",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Mesa 6 lugares" },
          searchableText: { Name: "Mesa 6 lugares" },
          viewOrder: 3,
        },
      ],
    };
    expect(
      searchCatalogSnapshot(products, { query: "quero ver gol 2020", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["VW Gol 2020"]);
    expect(
      searchCatalogSnapshot(products, { query: "preco gol 2020", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["VW Gol 2020"]);
    expect(
      searchCatalogSnapshot(products, { query: "quero o ap 104", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["Apartamento AP-104"]);
    expect(
      searchCatalogSnapshot(products, { query: "tem tv 55", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["TV Samsung 55"]);
    expect(searchCatalogSnapshot(products, { query: "quero AP 999", limit: 5 })).toMatchObject({
      status: "not_found",
      items: [],
    });
    expect(
      searchCatalogSnapshot(products, { query: "gol ate 80.000 km", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["VW Gol 2020"]);
    expect(
      searchCatalogSnapshot(products, { query: "mesa ate 6 lugares", limit: 5 }).items.map((i) => i.Name),
    ).toEqual(["Mesa 6 lugares"]);

    const urlSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        entry(
          "u1",
          {
            code: "AP-104",
            title: "Casa Jardins",
            url: "https://x.com/imovel/casa-jardins",
            type: "Casa",
            neighborhood: "Jardins",
            price: 900_000,
            rooms: 3,
            area: 120,
          },
          0,
        ),
        entry(
          "u2",
          {
            code: "P1",
            title: "Produto P",
            url: "https://x.com/?p=104",
            type: "Outro",
            neighborhood: "Centro",
            price: 100,
            rooms: 1,
            area: 10,
          },
          1,
        ),
        entry(
          "u3",
          {
            code: "P2",
            title: "Produto ID",
            url: "https://x.com/produto?id_produto=104",
            type: "Outro",
            neighborhood: "Centro",
            price: 100,
            rooms: 1,
            area: 10,
          },
          2,
        ),
        entry(
          "u4",
          {
            code: "P3",
            title: "Produto Hash",
            url: "https://x.com/#/imovel/104",
            type: "Outro",
            neighborhood: "Centro",
            price: 100,
            rooms: 1,
            area: 10,
          },
          3,
        ),
      ],
    };
    expect(
      searchCatalogSnapshot(urlSnap, { query: "https://x.com/imovel/casa-jardins?ref=whatsapp", limit: 5 }),
    ).toMatchObject({ status: "exact", items: [{ Código: "AP-104" }] });
    expect(
      searchCatalogSnapshot(urlSnap, { query: "https://x.com/imovel?id=104&ref=whatsapp", limit: 5 }),
    ).toMatchObject({ status: "ambiguous" });
    for (const missUrl of [
      "https://x.com/?p=999",
      "https://x.com/produto?id_produto=999",
      "https://x.com/#/imovel/999",
    ]) {
      expect(searchCatalogSnapshot(urlSnap, { query: missUrl, limit: 5 })).toMatchObject({
        status: "not_found",
        items: [],
      });
    }

    const unitsSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        {
          databaseId: "db_u",
          rowId: "s1",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Samsung Galaxy 128GB" },
          searchableText: { Name: "Samsung Galaxy 128GB" },
          viewOrder: 0,
        },
        {
          databaseId: "db_u",
          rowId: "s2",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "iPhone 15 256GB" },
          searchableText: { Name: "iPhone 15 256GB" },
          viewOrder: 1,
        },
        {
          databaseId: "db_u",
          rowId: "s3",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Shampoo 100ml" },
          searchableText: { Name: "Shampoo 100ml" },
          viewOrder: 2,
        },
        {
          databaseId: "db_u",
          rowId: "s4",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Casa Jardins" },
          searchableText: { Name: "Casa Jardins" },
          viewOrder: 3,
        },
        {
          databaseId: "db_u",
          rowId: "s5",
          columns: [{ id: "p_name", name: "Name", type: "text", searchable: true }],
          values: { Name: "Sala comercial 1º andar" },
          searchableText: { Name: "Sala comercial 1º andar" },
          viewOrder: 4,
        },
      ],
    };
    const ordinalRes = searchCatalogSnapshot(unitsSnap, { query: "casa jardins 1º andar", limit: 5 });
    expect(ordinalRes.status).toBe("matches");
    expect(ordinalRes.items[0]?.Name).toBe("Casa Jardins");
    const iphoneRes = searchCatalogSnapshot(unitsSnap, { query: "iphone 128gb", limit: 5 });
    expect(iphoneRes.status).toBe("matches");
    expect(iphoneRes.items.map((i) => i.Name).sort()).toEqual(["Samsung Galaxy 128GB", "iPhone 15 256GB"]);
    const perfumeRes = searchCatalogSnapshot(unitsSnap, { query: "perfume 100ml", limit: 5 });
    expect(perfumeRes.status).toBe("matches");
    expect(perfumeRes.items.map((i) => i.Name)).toEqual(["Shampoo 100ml"]);

    const trackerSnap: DeskCatalogSnapshot = {
      truncatedSource: false,
      entries: [
        entry(
          "t1",
          {
            code: "1",
            title: "Produto Um",
            url: "https://x.com/p/um",
            type: "Outro",
            neighborhood: "Centro",
            price: 10,
            rooms: 1,
            area: 10,
          },
          0,
        ),
        entry(
          "t2",
          {
            code: "AP-104",
            title: "Casa Jardins",
            url: "https://x.com/imovel/casa-jardins",
            type: "Casa",
            neighborhood: "Jardins",
            price: 900_000,
            rooms: 3,
            area: 120,
          },
          1,
        ),
        entry(
          "t3",
          {
            code: "AP-205",
            title: "Apartamento Moema",
            url: "https://x.com/imovel/ap-205",
            type: "Apartamento",
            neighborhood: "Moema",
            price: 480_000,
            rooms: 2,
            area: 72,
          },
          2,
        ),
      ],
    };
    for (const q of [
      "https://x.com/imovel/casa-jardins?gad_source=1&gclid=abc",
      "https://x.com/imovel/casa-jardins?gbraid=abc",
      "https://x.com/imovel/casa-jardins?wbraid=abc",
      "https://x.com/imovel/casa-jardins?srsltid=abc",
      "https://x.com/imovel/casa-jardins?igsh=abc",
      "https://x.com/imovel/casa-jardins?_gl=abc",
      "https://x.com/imovel/casa-jardins?_ga=123",
    ]) {
      expect(searchCatalogSnapshot(trackerSnap, { query: q, limit: 5 })).toMatchObject({
        status: "exact",
        items: [{ Código: "AP-104" }],
      });
    }
    expect(
      searchCatalogSnapshot(trackerSnap, { query: "https://x.com/imovel/ap-205?gad_source=1", limit: 5 }),
    ).toMatchObject({ status: "exact", items: [{ Código: "AP-205" }] });
    expect(
      searchCatalogSnapshot(trackerSnap, { query: "https://x.com/imovel/ap-999?gad_source=1", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [] });
    expect(
      searchCatalogSnapshot(trackerSnap, { query: "https://x.com/imovel/casa-jardins?page=1", limit: 5 }),
    ).toMatchObject({ status: "not_found", items: [] });

    const reaisSnap = realEstateSnapshot();
    expect(
      searchCatalogSnapshot(reaisSnap, { query: "apartamento ate 500000 reais", limit: 5 }).items.map(
        (i) => i.Código,
      ),
    ).toEqual(["AP-205"]);
    expect(
      searchCatalogSnapshot(reaisSnap, { query: "apartamento a partir de 600000 reais", limit: 5 }).items.map(
        (i) => i.Código,
      ),
    ).toEqual(["AP-104"]);
  });
});

describe("desk catalog & calendar integration", () => {
  let server: RunningServer;
  let model: ScriptedDesk;

  beforeAll(async () => {
    server = await startTestServer({
      fetchExternal: Object.assign(async () => Response.json({ ok: true }), { preconnect: () => {} }),
      env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    });
    model = scriptedDesk();
    bindDeskRuntime(server.deps, { model: model.port });
  }, SERVER_TEST_MS);

  afterAll(async () => {
    resetDeskRuntimeForTest(server.deps);
    await server.stop();
  }, SERVER_TEST_MS);

  async function seedPropertyCatalog() {
    const world = await deskWorld(server, model);
    const actor = { type: "person" as const, id: world.admin.user.id };
    const defs = [
      { id: "p_code", name: "Código", type: "text" as const },
      { id: "p_title", name: "Título", type: "text" as const },
      { id: "p_url", name: "URL", type: "url" as const },
      { id: "p_desc", name: "Descrição", type: "text" as const },
      { id: "p_status", name: "Status", type: "text" as const },
      { id: "p_price", name: "Preço", type: "number" as const },
      { id: "p_commission", name: "Comissão Privada", type: "text" as const },
      { id: "p_owner", name: "Telefone Dono", type: "text" as const },
    ];
    const longDesc = `${"Texto ".repeat(110)}TERMO_LONGO_APOS_500`;
    const base = await createDatabase(server.deps, {
      workspaceId: world.workspaceId,
      title: "Imóveis",
      actor,
      defs,
      titlePropId: "p_title",
      rows: [
        {
          p_code: "AP-104",
          p_title: "Apartamento São Paulo Jardins",
          p_url: "https://a4imov.com.br/imovel/AP-104",
          p_desc: longDesc,
          p_status: "public",
          p_price: 850_000,
          p_commission: "COMISSAO-SECRETA-77",
          p_owner: "+5511999998888",
        },
        {
          p_code: "AP-205",
          p_title: "Apartamento Vila Nova",
          p_url: "https://a4imov.com.br/imovel/AP-205",
          p_desc: "Próximo ao parque",
          p_status: "public",
          p_price: 600_000,
          p_commission: "COMISSAO-SECRETA-88",
          p_owner: "+5511977776666",
        },
        {
          p_code: "AP-306",
          p_title: "Apartamento Itaim",
          p_url: "https://a4imov.com.br/imovel/AP-306",
          p_desc: "Varanda gourmet",
          p_status: "public",
          p_price: 950_000,
          p_commission: "COMISSAO-SECRETA-99",
          p_owner: "+5511955554444",
        },
        {
          p_code: "AP-900",
          p_title: "Apartamento Vendido Privado",
          p_url: "https://a4imov.com.br/imovel/AP-900",
          p_desc: "Vendido",
          p_status: "sold",
          p_price: 400_000,
          p_commission: "COMISSAO-SOLD-11",
          p_owner: "+5511911112222",
        },
      ],
    });
    await server.deps.db
      .update(dbDatabases)
      .set({ sectorId: world.sectorId })
      .where(eq(dbDatabases.id, base.id));
    const [table] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id));
    if (!table) throw new Error("missing table");
    const publicViewId = newId("dbv");
    await server.deps.db.insert(dbViews).values({
      id: publicViewId,
      workspaceId: world.workspaceId,
      databaseId: base.id,
      tableId: table.id,
      name: "Público",
      type: "table",
      position: "z",
      config: { filter: { prop: "p_status", op: "eq", value: "public" } },
    });
    const patched = await world.patch({
      deskConfig: {
        debounceMs: 0,
        tools: ["catalog_search"],
        bases: [
          {
            databaseId: base.id,
            viewIds: [publicViewId],
            columns: ["p_code", "p_title", "p_url", "p_desc", "p_price"],
          },
        ],
      },
    });
    expect(patched.status).toBe(200);
    const bridge = await world.bridgeRow();
    if (!bridge) throw new Error("missing bridge");
    const snap: Snapshot = {
      workspaceId: world.workspaceId,
      bridgeId: bridge.id,
      version: bridge.version,
      epoch: bridge.destinationEpoch,
      sectorId: world.sectorId,
      conversationId: "ecv_catalog",
    };
    return { world, base, table, publicViewId, bridge, snap };
  }

  test(
    "finds exact items via double-slash URL, accents and code without hyphen, searches past char 500, never leaks private columns or filtered rows, and truncates over limit",
    async () => {
      const f = await seedPropertyCatalog();
      const byUrl = await deskCatalogSearch(
        server.deps,
        f.snap,
        { query: "https://a4imov.com.br//imóvel/AP-104/?utm_source=wa", limit: 5 },
        signal(),
      );
      expect(byUrl.status).toBe("exact");
      expect(byUrl.items[0]?.Código).toBe("AP-104");
      expect(String(byUrl.items[0]?.Descrição ?? "").length).toBeLessThanOrEqual(500);

      const byLateTerm = await deskCatalogSearch(
        server.deps,
        f.snap,
        { query: "TERMO_LONGO_APOS_500", limit: 5 },
        signal(),
      );
      expect(byLateTerm.status).toBe("matches");
      expect(byLateTerm.items.map((i) => i.Código)).toEqual(["AP-104"]);

      const byCode = await deskCatalogSearch(server.deps, f.snap, { query: "ap104", limit: 5 }, signal());
      expect(byCode.status).toBe("exact");
      expect(byCode.items[0]?.Código).toBe("AP-104");

      const byAccent = await deskCatalogSearch(
        server.deps,
        f.snap,
        { query: "apartamento sao paulo jardins", limit: 5 },
        signal(),
      );
      expect(byAccent.status).toBe("exact");
      expect(byAccent.items[0]?.Código).toBe("AP-104");

      for (const secret of [
        "COMISSAO-SECRETA-77",
        "+5511999998888",
        "999998888",
        "AP-900",
        "Vendido Privado",
        "COMISSAO-SOLD-11",
      ]) {
        const leakCheck = await deskCatalogSearch(server.deps, f.snap, { query: secret, limit: 5 }, signal());
        expect(leakCheck).toMatchObject({ status: "not_found", items: [], totalMatches: 0 });
      }

      const truncated = await deskCatalogSearch(
        server.deps,
        f.snap,
        { query: "apartamento", limit: 2 },
        signal(),
      );
      expect(truncated.status).toBe("truncated");
      expect(truncated.items).toHaveLength(2);
      expect(truncated.totalMatches).toBe(3);
    },
    SERVER_TEST_MS,
  );

  test(
    "returns unavailable instead of not_found on partial grant revocation and invalid view filters",
    async () => {
      const f = await seedPropertyCatalog();
      const baseB = await createDatabase(server.deps, {
        workspaceId: f.world.workspaceId,
        title: "Imóveis B",
        actor: { type: "person", id: f.world.admin.user.id },
        defs: [{ id: "p_name", name: "Título", type: "text" }],
        titlePropId: "p_name",
        rows: [{ p_name: "Exclusivo Base B" }],
      });
      const [tableB] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, baseB.id));
      if (!tableB) throw new Error("missing tableB");
      const viewB = newId("dbv");
      await server.deps.db.insert(dbViews).values({
        id: viewB,
        workspaceId: f.world.workspaceId,
        databaseId: baseB.id,
        tableId: tableB.id,
        name: "Público B",
        type: "table",
        position: "z",
        config: { filter: null },
      });
      const grantId = newId("sgr");
      await server.deps.db.insert(sectorGrants).values({
        id: grantId,
        workspaceId: f.world.workspaceId,
        sectorId: f.world.sectorId,
        resourceKind: "database",
        resourceId: baseB.id,
        mode: "read",
      });
      const patched = await f.world.patch({
        deskConfig: {
          debounceMs: 0,
          tools: ["catalog_search"],
          bases: [
            {
              databaseId: f.base.id,
              viewIds: [f.publicViewId],
              columns: ["p_code", "p_title", "p_url", "p_desc", "p_price"],
            },
            { databaseId: baseB.id, viewIds: [viewB], columns: ["p_name"] },
          ],
        },
      });
      expect(patched.status).toBe(200);
      const twoBaseBridge = await f.world.bridgeRow();
      if (!twoBaseBridge) throw new Error("missing twoBaseBridge");
      const twoBaseSnap: Snapshot = { ...f.snap, version: twoBaseBridge.version };

      await server.deps.db
        .update(sectorGrants)
        .set({ revokedAt: new Date() })
        .where(eq(sectorGrants.id, grantId));
      expect(
        await deskCatalogSearch(server.deps, twoBaseSnap, { query: "Exclusivo Base B", limit: 5 }, signal()),
      ).toEqual({ status: "unavailable", items: [], reason: "grant_revoked" });
      expect(
        await deskCatalogSearch(server.deps, twoBaseSnap, { query: "AP-104", limit: 5 }, signal()),
      ).toMatchObject({ status: "truncated", reason: "grant_revoked", totalMatches: 1 });

      const withoutStatus = f.table.defs.filter((d) => d.id !== "p_status");
      await server.deps.db.update(dbTables).set({ defs: withoutStatus }).where(eq(dbTables.id, f.table.id));
      await expect(
        loadDeskCatalogSnapshot(server.deps, twoBaseBridge, twoBaseSnap, signal()),
      ).rejects.toThrow(DeskCatalogUnavailableError);

      const res = await deskCatalogSearch(server.deps, twoBaseSnap, { query: "AP-104", limit: 5 }, signal());
      expect(res).toEqual({ status: "unavailable", items: [], reason: "filter_invalid" });

      const tools = new DeskToolset({
        ports: { catalogSearch: (q, s) => deskCatalogSearch(server.deps, twoBaseSnap, q, s) },
        leadFields: [],
        processes: [],
      });
      const looked = await tools.lookup(
        { tool: "catalog_search", query: { query: "AP-104", limit: 5 } },
        signal(),
      );
      expect(looked.isError).toBe(true);
      expect(looked.errorCode).toBe("catalog_unavailable");
      expect(JSON.parse(looked.content)).toMatchObject({ status: "unavailable", items: [] });

      await server.deps.db
        .update(externalBridges)
        .set({ deskConfig: { tools: ["catalog_search"], bases: [] } })
        .where(eq(externalBridges.id, f.bridge.id));
      expect(
        await deskCatalogSearch(server.deps, twoBaseSnap, { query: "AP-104", limit: 5 }, signal()),
      ).toEqual({ status: "unavailable", items: [], reason: "no_bases_granted" });
    },
    SERVER_TEST_MS,
  );

  test(
    "calendar_check returns unavailable on revoked, unread, busy overflow and events overflow, and truncated when over slot cap",
    async () => {
      const world = await deskWorld(server, model);
      const owner = world.admin.user.id;
      const cal = newId("ocal");
      await server.deps.db.insert(outsideCalendars).values({
        id: cal,
        workspaceId: world.workspaceId,
        userId: owner,
        name: "Agenda",
        url: "sealed",
        host: "cal.example",
        readAt: new Date(),
      });
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: world.workspaceId, sectorId: world.sectorId, userId: owner });
      const patched = await world.patch({
        deskConfig: {
          debounceMs: 0,
          tools: ["calendar_check"],
          calendarAvailability: { calendarIds: [cal] },
          timezone: "America/Sao_Paulo",
          businessHours: {
            days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
            start: "08:00",
            end: "20:00",
          },
        },
      });
      expect(patched.status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");
      const snap: Snapshot = {
        workspaceId: world.workspaceId,
        bridgeId: bridge.id,
        version: bridge.version,
        epoch: bridge.destinationEpoch,
        sectorId: world.sectorId,
        conversationId: "ecv_cal",
      };

      const startDay = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
      const endDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const busyRows = [];
      for (let d = 2; d <= 5; d++) {
        const day = new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
        for (let h = 11; h <= 22; h++) {
          busyRows.push({
            calendarId: cal,
            workspaceId: world.workspaceId,
            userId: owner,
            start: new Date(`${day}T${String(h).padStart(2, "0")}:00:00Z`),
            end: new Date(`${day}T${String(h).padStart(2, "0")}:20:00Z`),
          });
        }
      }
      await server.deps.db.insert(outsideBusyTimes).values(busyRows);
      const okCheck = await deskCalendarCheck(
        server.deps,
        snap,
        { from: startDay, to: endDay, durationMinutes: 30 },
        signal(),
      );
      expect(okCheck.status).toBe("ok");
      expect(okCheck.timezone).toBe("America/Sao_Paulo");
      expect(okCheck.slots.length).toBe(48);

      const day6 = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
      const extraBusy = [];
      for (let h = 11; h <= 22; h++) {
        extraBusy.push({
          calendarId: cal,
          workspaceId: world.workspaceId,
          userId: owner,
          start: new Date(`${day6}T${String(h).padStart(2, "0")}:00:00Z`),
          end: new Date(`${day6}T${String(h).padStart(2, "0")}:20:00Z`),
        });
      }
      await server.deps.db.insert(outsideBusyTimes).values(extraBusy);
      const truncated = await deskCalendarCheck(
        server.deps,
        snap,
        { from: startDay, to: day6, durationMinutes: 30 },
        signal(),
      );
      expect(truncated.status).toBe("truncated");
      expect(truncated.timezone).toBe("America/Sao_Paulo");
      expect(truncated.slots).toHaveLength(50);

      await server.deps.db.update(outsideCalendars).set({ readAt: null }).where(eq(outsideCalendars.id, cal));
      expect(await deskCalendarCheck(server.deps, snap, { from: startDay, to: endDay }, signal())).toEqual({
        status: "unavailable",
        slots: [],
        timezone: "America/Sao_Paulo",
        reason: "calendar_unread",
      });
      await server.deps.db
        .update(outsideCalendars)
        .set({ readAt: new Date() })
        .where(eq(outsideCalendars.id, cal));

      const eventsOverflow = Array.from({ length: 501 }, (_, i) => ({
        id: newId("cev"),
        workspaceId: world.workspaceId,
        title: `Ev ${i}`,
        start: new Date(`${startDay}T12:00:00Z`),
        end: new Date(`${startDay}T12:01:00Z`),
        participants: [{ type: "person" as const, id: owner }],
        createdBy: { type: "person" as const, id: owner },
      }));
      await server.deps.db.insert(calendarEntries).values(eventsOverflow);
      expect(await deskCalendarCheck(server.deps, snap, { from: startDay, to: endDay }, signal())).toEqual({
        status: "unavailable",
        slots: [],
        timezone: "America/Sao_Paulo",
        reason: "calendar_events_overflow",
      });
      await server.deps.db.delete(calendarEntries).where(eq(calendarEntries.workspaceId, world.workspaceId));

      const busyOverflow = Array.from({ length: BUSY_LIMIT + 1 }, (_, i) => ({
        calendarId: cal,
        workspaceId: world.workspaceId,
        userId: owner,
        start: new Date(Date.parse(`${startDay}T11:00:00Z`) + i * 1_000),
        end: new Date(Date.parse(`${startDay}T11:00:00Z`) + i * 1_000 + 500),
      }));
      await server.deps.db.insert(outsideBusyTimes).values(busyOverflow);
      expect(await deskCalendarCheck(server.deps, snap, { from: startDay, to: endDay }, signal())).toEqual({
        status: "unavailable",
        slots: [],
        timezone: "America/Sao_Paulo",
        reason: "calendar_busy_overflow",
      });

      await server.deps.db
        .delete(sectorMembers)
        .where(and(eq(sectorMembers.sectorId, world.sectorId), eq(sectorMembers.userId, owner)));
      expect(
        await deskCalendarCheck(
          server.deps,
          snap,
          { from: startDay, to: endDay, durationMinutes: 30 },
          signal(),
        ),
      ).toEqual({
        status: "unavailable",
        slots: [],
        reason: "calendar_access_revoked",
      });
    },
    SERVER_TEST_MS,
  );
});
