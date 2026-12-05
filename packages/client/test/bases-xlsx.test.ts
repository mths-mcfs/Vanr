// Binary HTTP transport tests for Bases XLSX client methods (zero base64 JSON wrapping).
import { describe, expect, test } from "bun:test";
import { createClient } from "../src/client.ts";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const sampleBase = {
  id: "db_1",
  title: "Sales",
  icon: null,
  kind: "database" as const,
  tableId: "dbt_1",
  page: null,
  rowCount: 1,
  createdBy: { type: "person" as const, id: "u1" },
  updatedAt: "2026-05-01T00:00:00.000Z",
  deletable: true,
  relationTargets: [],
  tables: [
    {
      id: "dbt_1",
      databaseId: "db_1",
      name: "Sales",
      titlePropId: "p_name",
      schemaVersion: 1,
      defs: [{ id: "p_name", name: "Name", type: "text" as const }],
      formulaErrors: {},
      recalc: { done: 0, pending: false, version: 0 },
    },
  ],
  views: [
    {
      id: "dbv_1",
      databaseId: "db_1",
      tableId: "dbt_1",
      name: "Grid",
      type: "table" as const,
      position: "a",
      config: {},
    },
  ],
};

describe("bases binary XLSX client transport", () => {
  test("exportBaseTableXlsx downloads raw XLSX bytes via GET without JSON/base64", async () => {
    const rawZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    let seenUrl = "";
    let seenMethod = "";
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        seenUrl = url;
        seenMethod = init.method ?? "GET";
        return new Response(rawZip, {
          status: 200,
          headers: {
            "content-type": XLSX_MIME,
            "content-disposition": `attachment; filename="Sales.xlsx"; filename*=UTF-8''Relat%C3%B3rio.xlsx`,
            "content-length": String(rawZip.byteLength),
          },
        });
      },
    });

    const download = await client.api.exportBaseTableXlsx({
      workspaceId: "ws_1",
      baseId: "db_1",
      tableId: "dbt_1",
      query: { viewId: "dbv_1" },
    });
    expect(seenMethod).toBe("GET");
    expect(seenUrl).toBe(
      "http://vanr.test/api/v1/workspaces/ws_1/bases/db_1/tables/dbt_1/export.xlsx?viewId=dbv_1",
    );
    expect(download.contentType).toBe(XLSX_MIME);
    expect(download.fileName).toBe("Relatório.xlsx");
    expect(download.size).toBe(rawZip.byteLength);
    const bytes = new Uint8Array(await (await download.blob()).arrayBuffer());
    expect(bytes).toEqual(rawZip);
  });

  test("importBaseXlsx and importBaseTableXlsx send raw binary Blob bodies over HTTP (zero base64 JSON)", async () => {
    const rawZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7]);
    const requests: { url: string; method: string; contentType: string; bytes: Uint8Array }[] = [];

    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        const blob = init.body instanceof Blob ? init.body : new Blob([]);
        requests.push({
          url,
          method: init.method ?? "GET",
          contentType: headers.get("content-type") ?? "",
          bytes: new Uint8Array(await blob.arrayBuffer()),
        });
        if (url.includes("/tables/")) {
          return Response.json({
            created: 2,
            skipped: 0,
            addedProps: [],
            table: sampleBase.tables[0],
          });
        }
        return Response.json(sampleBase, { status: 201 });
      },
    });

    const created = await client.api.importBaseXlsx({
      workspaceId: "ws_1",
      query: { title: "Q1 Sales" },
      body: new Blob([rawZip], { type: XLSX_MIME }),
    });
    expect(created.id).toBe("db_1");

    const appended = await client.api.importBaseTableXlsx({
      workspaceId: "ws_1",
      baseId: "db_1",
      tableId: "dbt_1",
      body: new Blob([rawZip], { type: XLSX_MIME }),
    });
    expect(appended.created).toBe(2);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe("http://vanr.test/api/v1/workspaces/ws_1/bases/import.xlsx?title=Q1+Sales");
    expect(requests[0]?.contentType).toBe("application/octet-stream");
    expect(requests[0]?.bytes).toEqual(rawZip);

    expect(requests[1]?.method).toBe("POST");
    expect(requests[1]?.url).toBe(
      "http://vanr.test/api/v1/workspaces/ws_1/bases/db_1/tables/dbt_1/import.xlsx",
    );
    expect(requests[1]?.contentType).toBe("application/octet-stream");
    expect(requests[1]?.bytes).toEqual(rawZip);
  });
});
