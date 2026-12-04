// Bases XLSX export & guarded import tests: typed round-trip, formula-injection defense,
// binary GET download, missing select option creation, and zip-bomb / malformed / XXE rejection.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { zipSync } from "fflate";
import { XLSX_MIME } from "../src/bases/io";
import type { RunningServer } from "../src/server";
import { basesApi } from "./bases-api";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@bases-xlsx.test`;

async function makeWorkbookBytes(rows: ExcelJS.CellValue[][], sheetName = "Sheet1"): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  for (const row of rows) ws.addRow(row);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf instanceof ArrayBuffer ? buf : (buf as Uint8Array));
}

describe("bases XLSX export and import", () => {
  test(
    "exports typed XLSX (JSON base64 + binary GET), guards formula injection, and round-trips into a Base",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "XLSX Lab");
      const api = basesApi(ana.browser);

      const base = await api.create(ws, { title: "Relatório Vendas" });
      const table = base.tables[0];
      if (!table) throw new Error("missing table");

      const updatedTable = await api.saveSchema(ws, base.id, table.id, {
        parentVersion: table.schemaVersion,
        defs: [
          ...table.defs,
          { id: "p_amt", name: "Amount", type: "number" },
          { id: "p_done", name: "Paid", type: "checkbox" },
          { id: "p_due", name: "Due", type: "date" },
          {
            id: "p_stage",
            name: "Stage",
            type: "select",
            options: [{ id: "opt_new", name: "New" }],
          },
        ],
      });
      const titleId = updatedTable.titlePropId;

      await api.createRow(ws, base.id, table.id, {
        props: {
          [titleId]: '=HYPERLINK("https://evil.example","Pay")',
          p_amt: 1250.5,
          p_done: true,
          p_due: { start: "2026-08-15" },
          p_stage: "opt_new",
        },
      });
      await api.createRow(ws, base.id, table.id, {
        props: {
          [titleId]: "+cmd|'/C calc'!A0",
          p_amt: -42,
          p_done: false,
          p_due: { start: "2026-09-01" },
          p_stage: "opt_new",
        },
      });

      // 1. Export via POST /export with format: "xlsx"
      const postExportRes = await ana.browser.json(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/export`,
        "POST",
        { format: "xlsx" },
      );
      expect(postExportRes.status).toBe(200);
      const exported = (await body(postExportRes)) as {
        fileName: string;
        csv: string;
        xlsxBase64: string;
        mimeType: string;
      };
      expect(exported.fileName).toBe("Relatório Vendas.xlsx");
      expect(exported.mimeType).toBe(XLSX_MIME);
      expect(typeof exported.xlsxBase64).toBe("string");

      const xlsxBytes = Buffer.from(exported.xlsxBase64, "base64");
      expect(xlsxBytes[0]).toBe(0x50);
      expect(xlsxBytes[1]).toBe(0x4b);

      // Verify typed cells & formula-injection neutralization with ExcelJS
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(
        xlsxBytes.buffer.slice(
          xlsxBytes.byteOffset,
          xlsxBytes.byteOffset + xlsxBytes.byteLength,
        ) as ArrayBuffer,
      );
      const sheet = wb.worksheets[0];
      if (!sheet) throw new Error("missing exported worksheet");
      expect(sheet.getRow(1).getCell(1).value).toBe("Name");
      // Untrusted strings starting with '=' and '+' are prefixed with apostrophe (plain string, NOT formula)
      expect(sheet.getRow(2).getCell(1).value).toBe('\'=HYPERLINK("https://evil.example","Pay")');
      expect(sheet.getRow(3).getCell(1).value).toBe("'+cmd|'/C calc'!A0");
      // Numbers, booleans, and dates are native typed ExcelJS values
      expect(sheet.getRow(2).getCell(2).value).toBe(1250.5);
      expect(sheet.getRow(2).getCell(3).value).toBe(true);
      expect(sheet.getRow(2).getCell(4).value).toBeInstanceOf(Date);
      expect((sheet.getRow(2).getCell(4).value as Date).toISOString().slice(0, 10)).toBe("2026-08-15");
      expect(sheet.getRow(3).getCell(2).value).toBe(-42);
      expect(sheet.getRow(3).getCell(3).value).toBe(false);

      // 2. Direct binary GET /export.xlsx download route
      const getRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/export.xlsx`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe(XLSX_MIME);
      expect(getRes.headers.get("content-disposition")).toContain("attachment;");
      expect(getRes.headers.get("content-disposition")).toContain(".xlsx");
      const getBytes = new Uint8Array(await getRes.arrayBuffer());
      expect(getBytes[0]).toBe(0x50);
      expect(getBytes[1]).toBe(0x4b);

      // 3. Round-trip: import exported XLSX into a brand-new Base and verify unprotection + types
      const createRes = await ana.browser.json(`/api/v1/workspaces/${ws}/bases/import`, "POST", {
        title: "Imported Copy",
        xlsxBase64: exported.xlsxBase64,
      });
      expect(createRes.status).toBe(201);
      const importedBase = (await body(createRes)) as {
        id: string;
        tables: { id: string; defs: { id: string; name: string; type: string }[]; titlePropId: string }[];
      };
      const impTable = importedBase.tables[0];
      if (!impTable) throw new Error("missing imported table");
      expect(impTable.defs.find((d) => d.name === "Amount")?.type).toBe("number");
      expect(impTable.defs.find((d) => d.name === "Paid")?.type).toBe("checkbox");
      expect(impTable.defs.find((d) => d.name === "Due")?.type).toBe("date");

      const queried = await api.query(ws, importedBase.id, impTable.id);
      expect(queried.total).toBe(2);
      const titles = queried.rows.map((r) => r.props[impTable.titlePropId]);
      // Formula-injection apostrophe is cleanly unprotected on round-trip
      expect(titles).toEqual(['=HYPERLINK("https://evil.example","Pay")', "+cmd|'/C calc'!A0"]);
      const amtId = impTable.defs.find((d) => d.name === "Amount")?.id ?? "";
      expect(queried.rows.map((r) => r.props[amtId])).toEqual([1250.5, -42]);

      // 4. Import into existing table creates missing select options (matching CSV import behavior)
      const extraBytes = await makeWorkbookBytes([
        ["Name", "Amount", "Stage"],
        ["Enterprise Deal", 9900, "Closed Won"],
      ]);
      const appendRes = await ana.browser.json(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/import`,
        "POST",
        { xlsxBase64: Buffer.from(extraBytes).toString("base64") },
      );
      expect(appendRes.status).toBe(200);
      const appendJson = (await body(appendRes)) as {
        created: number;
        skipped: number;
        table: { defs: { id: string; options?: { id: string; name: string }[] }[] };
      };
      expect(appendJson.created).toBe(1);
      expect(appendJson.skipped).toBe(0);
      const stageDef = appendJson.table.defs.find((d) => d.id === "p_stage");
      expect(stageDef?.options?.map((o) => o.name)).toContain("Closed Won");

      // 5. Existing CSV export still works identically
      const csvOut = await api.exportCsv(ws, base.id, table.id);
      expect(csvOut.fileName).toBe("Relatório Vendas.csv");
      expect(csvOut.csv).toContain("Enterprise Deal");
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects malformed base64, non-XLSX zip, zip bombs, path traversal, and XXE XML payloads",
    async () => {
      const ana = await signedIn(server, "Ana", email("sec"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Security Lab");
      const api = basesApi(ana.browser);
      const base = await api.create(ws, { title: "Guard" });
      const table = base.tables[0];
      if (!table) throw new Error("missing table");

      const postImport = async (xlsxBase64: string) => {
        const res = await ana.browser.json(
          `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/import`,
          "POST",
          { xlsxBase64 },
        );
        return { status: res.status, body: (await body(res)) as { error?: { code?: string } } };
      };

      // Invalid base64
      const badB64 = await postImport("not-valid!base64!!!");
      expect(badB64.status).toBe(400);
      expect(badB64.body.error?.code).toBe("base.xlsx_invalid");

      // Plain text disguised as .xlsx
      const notZip = await postImport(Buffer.from("hello world not a zip").toString("base64"));
      expect(notZip.status).toBe(400);
      expect(notZip.body.error?.code).toBe("base.xlsx_invalid");

      // Valid ZIP missing xl/worksheets/
      const plainZip = zipSync({ "readme.txt": new TextEncoder().encode("hi") });
      const missingSheet = await postImport(Buffer.from(plainZip).toString("base64"));
      expect(missingSheet.status).toBe(400);
      expect(missingSheet.body.error?.code).toBe("base.xlsx_invalid");

      // Zip bomb: ~6 KB compressed -> 6 MB zeros (>100x compression ratio)
      const bomb = zipSync(
        {
          "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
          "xl/worksheets/sheet1.xml": new Uint8Array(6 * 1024 * 1024),
        },
        { level: 9 },
      );
      const bombRes = await postImport(Buffer.from(bomb).toString("base64"));
      expect(bombRes.status).toBe(400);
      expect(bombRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Path traversal inside ZIP
      const traversal = zipSync({
        "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
        "../evil.xml": new TextEncoder().encode("<x/>"),
        "xl/worksheets/sheet1.xml": new TextEncoder().encode("<worksheet/>"),
      });
      const travRes = await postImport(Buffer.from(traversal).toString("base64"));
      expect(travRes.status).toBe(400);
      expect(travRes.body.error?.code).toBe("base.xlsx_unsafe");

      // XXE / DOCTYPE declaration inside worksheet XML
      const xxe = zipSync({
        "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
        "xl/worksheets/sheet1.xml": new TextEncoder().encode(
          '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet/>',
        ),
      });
      const xxeRes = await postImport(Buffer.from(xxe).toString("base64"));
      expect(xxeRes.status).toBe(400);
      expect(xxeRes.body.error?.code).toBe("base.xlsx_unsafe");
    },
    SERVER_TEST_MS,
  );
});
