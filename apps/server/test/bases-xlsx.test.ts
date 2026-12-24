// Bases XLSX export & guarded binary import tests: typed round-trip (preserving text postal codes and
// midnight datetimes), formula-injection defense, binary HTTP upload/download transport, polyglot ZIP
// sanitization, chunk-boundary XML comment scanning, worksheet-scoped <mergeCell> limits, and reserved
// Excel worksheet name normalization.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient } from "@vanr/client";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import { deflateSync, zipSync } from "fflate";
import { databaseById } from "../src/bases/core";
import {
  exportBaseName,
  exportCsv,
  exportXlsx,
  importXlsx,
  numFmtHasTime,
  parseXlsxBuffer,
  parseXlsxGrid,
  safeExcelSheetName,
  scanMergeCellRefs,
  XLSX_MIME,
} from "../src/bases/io";
import { importRows } from "../src/bases/write";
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

/**
 * Builds a valid ZIP whose final entry uses general-purpose bit 3 (0x0008) with a 12-byte unsigned
 * or 16-byte signed data descriptor and DEFLATE compression, matching streaming ZIP producers.
 */
function makeZipWithDataDescriptorOnLastEntry(
  entries: [string, Uint8Array][],
  signedDescriptor: boolean,
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  entries.forEach(([name, raw], idx) => {
    const isLast = idx === entries.length - 1;
    const nameBytes = enc.encode(name);
    const compressed = deflateSync(raw, { level: 6 });
    const crc = Number(Bun.hash.crc32(raw)) >>> 0;
    const flags = isLast ? 0x0008 : 0x0000;

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, 8, true); // DEFLATE
    lv.setUint32(14, isLast ? 0 : crc, true);
    lv.setUint32(18, isLast ? 0 : compressed.byteLength, true);
    lv.setUint32(22, isLast ? 0 : raw.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const descriptor = isLast
      ? (() => {
          const d = new Uint8Array(signedDescriptor ? 16 : 12);
          const dv = new DataView(d.buffer);
          let p = 0;
          if (signedDescriptor) {
            dv.setUint32(p, 0x08074b50, true);
            p += 4;
          }
          dv.setUint32(p, crc, true);
          dv.setUint32(p + 4, compressed.byteLength, true);
          dv.setUint32(p + 8, raw.byteLength, true);
          return d;
        })()
      : new Uint8Array(0);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localParts.push(lfh, compressed, descriptor);
    cdParts.push(cd);
    offset += lfh.byteLength + compressed.byteLength + descriptor.byteLength;
  });

  const cdStart = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);

  const total = cdStart + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

/**
 * Builds a ZIP whose Central Directory entry for `xl/worksheets/sheet1.xml` points to a smuggled local
 * entry embedded inside `customXml/payload.bin` (a real EOCD/CD-vs-local-header divergence exploit:
 * raw JSZip reads `smuggledSheetXml`, whereas fflate's streaming local-header reader only sees the
 * benign `xl/worksheets/sheet1.xml` and opaque `customXml/payload.bin`).
 */
function makeCdSmugglingZip(
  benignZipEntries: Record<string, Uint8Array>,
  smuggledSheetXml: Uint8Array,
): Uint8Array {
  const smuggledSingle = zipSync({ "xl/worksheets/sheet1.xml": smuggledSheetXml }, { level: 0 });
  const smuggledView = new DataView(
    smuggledSingle.buffer,
    smuggledSingle.byteOffset,
    smuggledSingle.byteLength,
  );
  // Extract just the Local File Header + file data of the smuggled entry (before its Central Directory).
  let smuggledCdPos = -1;
  for (let i = smuggledSingle.byteLength - 22; i >= 0; i--) {
    if (smuggledView.getUint32(i, true) === 0x06054b50) {
      smuggledCdPos = smuggledView.getUint32(i + 16, true);
      break;
    }
  }
  if (smuggledCdPos === -1) throw new Error("missing CD in smuggled zip");
  const smuggledLocalRecord = smuggledSingle.subarray(0, smuggledCdPos);
  const smuggledCrc = smuggledView.getUint32(14, true);
  const smuggledSize = smuggledView.getUint32(22, true);

  const combined = zipSync(
    {
      ...benignZipEntries,
      "customXml/payload.bin": smuggledLocalRecord,
    },
    { level: 0 },
  );
  const out = new Uint8Array(combined);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const dec = new TextDecoder();

  // Locate EOCD and Central Directory
  let eocdPos = -1;
  for (let i = out.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) throw new Error("missing EOCD");
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const cdSize = view.getUint32(eocdPos + 12, true);

  // Find payload.bin's data start offset and repoint sheet1.xml's Central Directory record at it.
  let payloadDataOffset = -1;
  let sheetCdPos = -1;
  let pos = cdOffset;
  while (pos < cdOffset + cdSize) {
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const name = dec.decode(out.subarray(pos + 46, pos + 46 + nameLen));
    const localOffset = view.getUint32(pos + 42, true);
    if (name === "customXml/payload.bin") {
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      payloadDataOffset = localOffset + 30 + localNameLen + localExtraLen;
    } else if (name === "xl/worksheets/sheet1.xml") {
      sheetCdPos = pos;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (payloadDataOffset === -1 || sheetCdPos === -1) throw new Error("failed to locate CD entries");

  // Patch sheet1.xml's CD record to point to the smuggled local header inside customXml/payload.bin
  view.setUint32(sheetCdPos + 16, smuggledCrc, true);
  view.setUint32(sheetCdPos + 20, smuggledSize, true);
  view.setUint32(sheetCdPos + 24, smuggledSize, true);
  view.setUint32(sheetCdPos + 42, payloadDataOffset, true);
  return out;
}

/** Shifts Central Directory and EOCD offsets of `tailZip` so `headZip + tailZip` forms a ZIP polyglot. */
function makePolyglotZip(headZip: Uint8Array, tailZip: Uint8Array): Uint8Array {
  const shift = headZip.byteLength;
  const shifted = new Uint8Array(tailZip);
  const view = new DataView(shifted.buffer, shifted.byteOffset, shifted.byteLength);

  let eocdPos = -1;
  for (let i = shifted.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) throw new Error("missing EOCD in tailZip");

  const cdOffset = view.getUint32(eocdPos + 16, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  view.setUint32(eocdPos + 16, cdOffset + shift, true);

  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos < cdEnd) {
    if (view.getUint32(pos, true) !== 0x02014b50) throw new Error("invalid central directory entry");
    const localOffset = view.getUint32(pos + 42, true);
    view.setUint32(pos + 42, localOffset + shift, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  const out = new Uint8Array(headZip.byteLength + shifted.byteLength);
  out.set(headZip, 0);
  out.set(shifted, headZip.byteLength);
  return out;
}

describe("bases XLSX export and import", () => {
  test(
    "exports and imports XLSX over binary HTTP (and @vanr/client), preserves native cell kinds & midnight datetimes, guards formula injection, and handles reserved History title",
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
          { id: "p_at", name: "Scheduled", type: "date", withTime: true },
          { id: "p_zip", name: "Postal", type: "text" },
          { id: "p_flag", name: "FlagText", type: "text" },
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
          p_at: { start: "2026-05-01T00:00:00.000Z" },
          p_zip: "00123",
          p_flag: "true",
          p_stage: "opt_new",
        },
      });
      await api.createRow(ws, base.id, table.id, {
        props: {
          [titleId]: "+cmd|'/C calc'!A0",
          p_amt: -42,
          p_done: false,
          p_due: { start: "2026-09-01" },
          p_at: { start: "2026-05-02T14:30:00.000Z" },
          p_zip: "00456",
          p_flag: "false",
          p_stage: "opt_new",
        },
      });

      // 1. Direct binary GET /export.xlsx download route
      const getRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/export.xlsx`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe(XLSX_MIME);
      expect(getRes.headers.get("content-disposition")).toContain("attachment;");
      expect(getRes.headers.get("content-disposition")).toContain(".xlsx");
      const xlsxBytes = new Uint8Array(await getRes.arrayBuffer());
      expect(xlsxBytes[0]).toBe(0x50);
      expect(xlsxBytes[1]).toBe(0x4b);

      // Verify typed cells, date numFmts, string postal codes, and formula-injection neutralization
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
      expect(sheet.getRow(2).getCell(1).value).toBe('\'=HYPERLINK("https://evil.example","Pay")');
      expect(sheet.getRow(3).getCell(1).value).toBe("'+cmd|'/C calc'!A0");
      expect(sheet.getRow(2).getCell(2).value).toBe(1250.5);
      expect(sheet.getRow(2).getCell(3).value).toBe(true);
      expect(sheet.getRow(2).getCell(4).value).toBeInstanceOf(Date);
      expect(sheet.getRow(2).getCell(4).numFmt).toBe("yyyy-mm-dd");
      expect(sheet.getRow(2).getCell(5).value).toBeInstanceOf(Date);
      expect(sheet.getRow(2).getCell(5).numFmt).toBe("yyyy-mm-dd hh:mm:ss");
      expect(sheet.getRow(2).getCell(6).value).toBe("00123");
      expect(sheet.getRow(2).getCell(6).type).toBe(ExcelJS.ValueType.String);

      // 2. Round-trip over real binary HTTP POST /bases/import.xlsx with XLSX_MIME (zero base64 JSON)
      const createRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/import.xlsx?title=${encodeURIComponent("Imported Copy")}`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(xlsxBytes),
        },
      );
      expect(createRes.status).toBe(201);
      const importedBase = (await body(createRes)) as {
        id: string;
        tables: {
          id: string;
          defs: { id: string; name: string; type: string; withTime?: boolean }[];
          titlePropId: string;
        }[];
      };
      const impTable = importedBase.tables[0];
      if (!impTable) throw new Error("missing imported table");
      expect(impTable.defs.find((d) => d.name === "Amount")?.type).toBe("number");
      expect(impTable.defs.find((d) => d.name === "Paid")?.type).toBe("checkbox");
      expect(impTable.defs.find((d) => d.name === "Due")?.type).toBe("date");
      expect(impTable.defs.find((d) => d.name === "Due")?.withTime).toBeUndefined();
      expect(impTable.defs.find((d) => d.name === "Scheduled")?.type).toBe("date");
      expect(impTable.defs.find((d) => d.name === "Scheduled")?.withTime).toBe(true);
      // Native Excel string cells MUST stay text (never coerced to number or checkbox)
      expect(impTable.defs.find((d) => d.name === "Postal")?.type).toBe("text");
      expect(impTable.defs.find((d) => d.name === "FlagText")?.type).toBe("text");

      const queried = await api.query(ws, importedBase.id, impTable.id);
      expect(queried.total).toBe(2);
      const titles = queried.rows.map((r) => r.props[impTable.titlePropId]);
      expect(titles).toEqual(['=HYPERLINK("https://evil.example","Pay")', "+cmd|'/C calc'!A0"]);
      const amtId = impTable.defs.find((d) => d.name === "Amount")?.id ?? "";
      const dueId = impTable.defs.find((d) => d.name === "Due")?.id ?? "";
      const atId = impTable.defs.find((d) => d.name === "Scheduled")?.id ?? "";
      const zipId = impTable.defs.find((d) => d.name === "Postal")?.id ?? "";
      const flagId = impTable.defs.find((d) => d.name === "FlagText")?.id ?? "";
      expect(queried.rows.map((r) => r.props[amtId])).toEqual([1250.5, -42]);
      expect(queried.rows.map((r) => r.props[dueId])).toEqual([
        { start: "2026-08-15" },
        { start: "2026-09-01" },
      ]);
      // Midnight datetime instant preserves its full timestamp on round-trip
      expect(queried.rows.map((r) => r.props[atId])).toEqual([
        { start: "2026-05-01T00:00:00.000Z" },
        { start: "2026-05-02T14:30:00.000Z" },
      ]);
      // Leading-zero text postal codes preserve exact strings
      expect(queried.rows.map((r) => r.props[zipId])).toEqual(["00123", "00456"]);
      expect(queried.rows.map((r) => r.props[flagId])).toEqual(["true", "false"]);

      // 3. End-to-end @vanr/client binary transport (exportBaseTableXlsx, importBaseXlsx, importBaseTableXlsx)
      const client = createClient({
        baseUrl: server.url,
        fetch: (url, init) => {
          const parsed = new URL(url);
          return ana.browser.fetch(`${parsed.pathname}${parsed.search}`, init);
        },
      });
      const download = await client.api.exportBaseTableXlsx({
        workspaceId: ws,
        baseId: base.id,
        tableId: table.id,
      });
      expect(download.contentType).toBe(XLSX_MIME);
      expect(download.fileName).toBe("Relatório Vendas.xlsx");
      const downloadedBlob = await download.blob();
      expect(downloadedBlob.size).toBeGreaterThan(0);

      const clientImported = await client.api.importBaseXlsx({
        workspaceId: ws,
        query: { title: "Client Binary Base" },
        body: downloadedBlob,
      });
      expect(clientImported.title).toBe("Client Binary Base");

      const extraBytes = await makeWorkbookBytes([
        ["Name", "Amount", "Stage"],
        ["Enterprise Deal", 9900, "Closed Won"],
      ]);
      const appendJson = await client.api.importBaseTableXlsx({
        workspaceId: ws,
        baseId: base.id,
        tableId: table.id,
        body: new Blob([new Uint8Array(extraBytes)], { type: XLSX_MIME }),
      });
      expect(appendJson.created).toBe(1);
      expect(appendJson.skipped).toBe(0);
      const stageDef = appendJson.table.defs.find((d) => d.id === "p_stage");
      expect(stageDef?.options?.map((o) => o.name)).toContain("Closed Won");

      // 4. Non-binary Content-Type on binary upload routes is rejected with 415 (CSRF guard intact)
      const badMimeRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/import.xlsx`,
        {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "not-binary",
        },
      );
      expect(badMimeRes.status).toBe(415);

      const formMimeRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/import.xlsx?title=Blocked`,
        {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=abc" },
          body: "--abc--",
        },
      );
      expect(formMimeRes.status).toBe(415);

      // 5. Reserved Excel worksheet name "History" exports cleanly (200, never 500) and reimports
      const historyBase = await api.create(ws, { title: "History" });
      const historyTable = historyBase.tables[0];
      if (!historyTable) throw new Error("missing History table");
      await api.createRow(ws, historyBase.id, historyTable.id, {
        props: { [historyTable.titlePropId]: "First event" },
      });
      const historyExport = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${historyBase.id}/tables/${historyTable.id}/export.xlsx`,
      );
      expect(historyExport.status).toBe(200);
      const historyBytes = new Uint8Array(await historyExport.arrayBuffer());
      const historyWb = new ExcelJS.Workbook();
      await historyWb.xlsx.load(
        historyBytes.buffer.slice(
          historyBytes.byteOffset,
          historyBytes.byteOffset + historyBytes.byteLength,
        ) as ArrayBuffer,
      );
      expect(historyWb.worksheets[0]?.name).toBe("History (1)");
      const parsedHistory = await parseXlsxBuffer(historyBytes);
      expect(parsedHistory).toEqual([["Name"], ["First event"]]);

      // 6. Existing CSV export still works identically
      const csvOut = await api.exportCsv(ws, base.id, table.id);
      expect(csvOut.fileName).toBe("Relatório Vendas.csv");
      expect(csvOut.csv).toContain("Enterprise Deal");
    },
    SERVER_TEST_MS,
  );

  test(
    "neutralizes ZIP polyglots, handles comment-opener chunk splits, scopes mergeCell checks to worksheets, and rejects unsafe archives",
    async () => {
      const ana = await signedIn(server, "Ana", email("sec"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Security Lab");
      const api = basesApi(ana.browser);
      const base = await api.create(ws, { title: "Guard" });
      const table = base.tables[0];
      if (!table) throw new Error("missing table");

      const postImport = async (bytes: Uint8Array, contentType = XLSX_MIME) => {
        const res = await ana.browser.fetch(
          `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${table.id}/import.xlsx`,
          {
            method: "POST",
            headers: { "content-type": contentType },
            body: new Uint8Array(bytes),
          },
        );
        return { status: res.status, body: (await body(res)) as { error?: { code?: string } } };
      };

      // Plain text disguised as .xlsx
      const notZip = await postImport(new TextEncoder().encode("hello world not a zip"));
      expect(notZip.status).toBe(400);
      expect(notZip.body.error?.code).toBe("base.xlsx_invalid");

      // Valid ZIP missing xl/worksheets/
      const plainZip = zipSync({ "readme.txt": new TextEncoder().encode("hi") });
      const missingSheet = await postImport(plainZip);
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
      const bombRes = await postImport(bomb);
      expect(bombRes.status).toBe(400);
      expect(bombRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Path traversal inside ZIP
      const traversal = zipSync({
        "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
        "../evil.xml": new TextEncoder().encode("<x/>"),
        "xl/worksheets/sheet1.xml": new TextEncoder().encode("<worksheet/>"),
      });
      const travRes = await postImport(traversal);
      expect(travRes.status).toBe(400);
      expect(travRes.body.error?.code).toBe("base.xlsx_unsafe");

      // XXE / DOCTYPE declaration inside worksheet XML
      const xxe = zipSync({
        "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
        "xl/worksheets/sheet1.xml": new TextEncoder().encode(
          '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet/>',
        ),
      });
      const xxeRes = await postImport(xxe);
      expect(xxeRes.status).toBe(400);
      expect(xxeRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Forged originalSize=1 zip bomb: chunked Unzip aborts as soon as inflated bytes cross the cap.
      const rawBomb = zipSync(
        {
          "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
          "xl/worksheets/sheet1.xml": new Uint8Array(50 * 1024 * 1024),
        },
        { level: 9 },
      );
      const forgedBomb = new Uint8Array(rawBomb);
      const bombView = new DataView(forgedBomb.buffer);
      for (let i = 0; i < forgedBomb.length - 30; i++) {
        if (
          forgedBomb[i] === 0x50 &&
          forgedBomb[i + 1] === 0x4b &&
          forgedBomb[i + 2] === 0x03 &&
          forgedBomb[i + 3] === 0x04 &&
          bombView.getUint32(i + 22, true) > 1000
        ) {
          bombView.setUint32(i + 22, 1, true);
        }
        if (
          forgedBomb[i] === 0x50 &&
          forgedBomb[i + 1] === 0x4b &&
          forgedBomb[i + 2] === 0x01 &&
          forgedBomb[i + 3] === 0x02 &&
          bombView.getUint32(i + 24, true) > 1000
        ) {
          bombView.setUint32(i + 24, 1, true);
        }
      }
      const forgedRes = await postImport(forgedBomb);
      expect(forgedRes.status).toBe(400);
      expect(forgedRes.body.error?.code).toBe("base.xlsx_unsafe");

      const enc = new TextEncoder();
      const makeSheetZip = (
        mergeCellsXml: string,
        extraEntries: Record<string, Uint8Array> = {},
        rowName = "Ok",
      ) =>
        zipSync(
          {
            "[Content_Types].xml": enc.encode(
              '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
            ),
            "_rels/.rels": enc.encode(
              '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
            ),
            "xl/workbook.xml": enc.encode(
              '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
            ),
            "xl/_rels/workbook.xml.rels": enc.encode(
              '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
            ),
            "xl/worksheets/sheet1.xml": enc.encode(
              `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Note</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>${rowName}</t></is></c></row></sheetData>${mergeCellsXml}</worksheet>`,
            ),
            ...extraEntries,
          },
          { level: 0 },
        );

      // Major 1 regression (variant A): concatenated ZIP polyglot is rejected due to duplicate entries.
      const goodPolyglotHead = makeSheetZip("", {}, "SafeRow");
      const evilPolyglotTail = makeSheetZip(
        '<mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>',
        {},
        "EvilRow",
      );
      const polyglot = makePolyglotZip(goodPolyglotHead, evilPolyglotTail);
      const polyglotRes = await postImport(polyglot);
      expect(polyglotRes.status).toBe(400);
      expect(polyglotRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Fix 2 regression: Central-Directory offset smuggling (inconsistent CD vs Local File Headers)
      // MUST be rejected outright BEFORE rebuilding the canonical STORE ZIP.
      const benignEntries: Record<string, Uint8Array> = {
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        ),
        "_rels/.rels": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        ),
        "xl/workbook.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        ),
        "xl/_rels/workbook.xml.rels": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        ),
        "xl/worksheets/sheet1.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>SafeRow</t></is></c></row></sheetData></worksheet>',
        ),
      };
      const smuggledSheet = enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>EvilRow</t></is></c></row></sheetData></worksheet>',
      );
      const cdSmuggled = makeCdSmugglingZip(benignEntries, smuggledSheet);
      // Prove raw ExcelJS (without our CD validation) WOULD have been tricked into reading "EvilRow"
      const rawWb = new ExcelJS.Workbook();
      await rawWb.xlsx.load(
        cdSmuggled.buffer.slice(
          cdSmuggled.byteOffset,
          cdSmuggled.byteOffset + cdSmuggled.byteLength,
        ) as ArrayBuffer,
      );
      expect(rawWb.worksheets[0]?.getRow(2).getCell(1).value).toBe("EvilRow");
      // Our guarded parser strictly rejects inconsistent Central Directory references before rebuilding
      await expect(parseXlsxBuffer(cdSmuggled)).rejects.toMatchObject({
        status: 400,
        code: "base.xlsx_unsafe",
      });
      const smuggledRes = await postImport(cdSmuggled);
      expect(smuggledRes.status).toBe(400);
      expect(smuggledRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Fix 1 regression: non-canonical ZIP entry names (./, //, leading /, /./, \) are strictly rejected
      // before duplicate detection, worksheet classification, XML scanning, or STORE ZIP rebuilding.
      for (const badPath of [
        "./xl/worksheets/sheet1.xml",
        "xl//worksheets/sheet1.xml",
        "/xl/worksheets/sheet1.xml",
        "xl/./worksheets/sheet1.xml",
        "xl\\worksheets\\sheet1.xml",
      ]) {
        const nonCanonicalZip = zipSync(
          { ...benignEntries, [badPath]: benignEntries["xl/worksheets/sheet1.xml"] as Uint8Array },
          { level: 0 },
        );
        const nonCanonicalRes = await postImport(nonCanonicalZip);
        expect(nonCanonicalRes.status).toBe(400);
        expect(nonCanonicalRes.body.error?.code).toBe("base.xlsx_unsafe");
      }

      // Fix 3 regression: worksheet structural limits (<row>, <c>, col bounds) are enforced across ALL
      // worksheets during streaming preflight BEFORE ExcelJS materializes the workbook.
      // Variant A: compact multi-sheet cell bomb (> 500,000 cells on Sheet 2, under 40 MB and < 100x ratio)
      const fiftyCells = "<c/>".repeat(50);
      const manyRowsXml = `<row>${fiftyCells}</row>`.repeat(10_001); // 500,050 cells, ~2.1 MB uncompressed
      const incompressiblePad = new Uint8Array(35_000);
      for (let i = 0; i < incompressiblePad.length; i++) {
        incompressiblePad[i] = (i * 73 + ((i * i) % 251)) & 0xff;
      }
      const multiSheetCellBomb = zipSync(
        {
          ...benignEntries,
          "xl/worksheets/sheet2.xml": enc.encode(
            `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${manyRowsXml}</sheetData></worksheet>`,
          ),
          "docProps/pad.bin": incompressiblePad,
        },
        { level: 9 },
      );
      const cellBombRes = await postImport(multiSheetCellBomb);
      expect(cellBombRes.status).toBe(400);
      expect(cellBombRes.body.error?.code).toBe("base.xlsx_too_many_cells");

      // Variant B: hidden Sheet 2 exceeds column cap (GS1 = col 201 > XLSX_LIMITS.maxCols 200) while Sheet 1 has only 1 col
      const sheet2ColBomb = zipSync(
        {
          ...benignEntries,
          "xl/worksheets/sheet2.xml": enc.encode(
            '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="GS1"><v>1</v></c></row></sheetData></worksheet>',
          ),
        },
        { level: 6 },
      );
      const colBombRes = await postImport(sheet2ColBomb);
      expect(colBombRes.status).toBe(400);
      expect(colBombRes.body.error?.code).toBe("base.xlsx_too_many_columns");

      // Variant C: hidden Sheet 2 sparse row beyond maxRows + 1 (row 60,000) rejected before ExcelJS allocates it
      const sheet2RowBomb = zipSync(
        {
          ...benignEntries,
          "xl/worksheets/sheet2.xml": enc.encode(
            '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="60000"><c r="A60000"><v>1</v></c></row></sheetData></worksheet>',
          ),
        },
        { level: 6 },
      );
      const rowBombRes = await postImport(sheet2RowBomb);
      expect(rowBombRes.status).toBe(400);
      expect(rowBombRes.body.error?.code).toBe("base.xlsx_too_many_rows");

      // Variant D: worksheet targeted via workbook.xml.rels outside xl/worksheets/ is also structurally capped
      const relTargetColBomb = zipSync({
        "[Content_Types].xml": benignEntries["[Content_Types].xml"] as Uint8Array,
        "xl/_rels/workbook.xml.rels": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="custom/wideSheet.xml"/></Relationships>',
        ),
        "xl/custom/wideSheet.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="XFD1"><v>1</v></c></row></sheetData></worksheet>',
        ),
      });
      const relColRes = await postImport(relTargetColBomb);
      expect(relColRes.status).toBe(400);
      expect(relColRes.body.error?.code).toBe("base.xlsx_too_many_columns");

      // Round 3 Fix 1: validate BOTH <col min> and <col max> + workbook-wide expanded column budget
      for (const badColsXml of [
        '<cols><col min="100000" max="100000" width="10"/></cols>',
        '<cols><col min="100000" width="10"/></cols>',
        '<cols><col max="10" width="10"/></cols>',
        '<cols><col min="5" max="2" width="10"/></cols>',
      ]) {
        const badColZip = zipSync(
          {
            ...benignEntries,
            "xl/worksheets/sheet1.xml": enc.encode(
              `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${badColsXml}<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row></sheetData></worksheet>`,
            ),
          },
          { level: 0 },
        );
        const badColRes = await postImport(badColZip);
        expect(badColRes.status).toBe(400);
        expect(badColRes.body.error?.code).toBe("base.xlsx_unsafe");
      }

      // Excessive expanded <col> definitions across sheets (3 * 16,384 = 49,152 > 32,768) rejected pre-load
      const wideColsSheet = enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="16384" width="10"/></cols><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row></sheetData></worksheet>',
      );
      const expandedColsBomb = zipSync(
        {
          ...benignEntries,
          "xl/worksheets/sheet1.xml": wideColsSheet,
          "xl/worksheets/sheet2.xml": wideColsSheet,
          "xl/worksheets/sheet3.xml": wideColsSheet,
        },
        { level: 6 },
      );
      const expandedColsRes = await postImport(expandedColsBomb);
      expect(expandedColsRes.status).toBe(400);
      expect(expandedColsRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Round 4 Fix 1: narrow high-index <col min="16384" max="16384"/> across 3 sheets still triggers
      // 3 * 16,384 = 49,152 gap-filled column allocations in ExcelJS and must be rejected pre-load.
      const narrowHighColSheet = enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="16384" max="16384" width="10"/></cols><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row></sheetData></worksheet>',
      );
      const gapFillColsBomb = zipSync(
        {
          ...benignEntries,
          "xl/worksheets/sheet1.xml": narrowHighColSheet,
          "xl/worksheets/sheet2.xml": narrowHighColSheet,
          "xl/worksheets/sheet3.xml": narrowHighColSheet,
        },
        { level: 6 },
      );
      const gapFillColsRes = await postImport(gapFillColsBomb);
      expect(gapFillColsRes.status).toBe(400);
      expect(gapFillColsRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Round 3 Fix 4 + Round 4 Fix 2: O(N) segment trie rejects file collisions with implicit parent
      // directories in EITHER order as well as overlong (> 512 bytes) and overly deep (> 32 segments) paths.
      for (const collidingEntries of [
        [
          ...Object.entries(benignEntries),
          ["custom/part", enc.encode("file")] as [string, Uint8Array],
          ["custom/part/child.xml", enc.encode("<x/>")] as [string, Uint8Array],
        ],
        [
          ...Object.entries(benignEntries),
          ["custom/part/child.xml", enc.encode("<x/>")] as [string, Uint8Array],
          ["custom/part", enc.encode("file")] as [string, Uint8Array],
        ],
        [
          ...Object.entries(benignEntries),
          ["custom/part/child.xml", enc.encode("<x/>")] as [string, Uint8Array],
          ["CUSTOM/PART", enc.encode("file")] as [string, Uint8Array],
        ],
        [
          ...Object.entries(benignEntries),
          [`custom/${"a".repeat(520)}.xml`, enc.encode("<x/>")] as [string, Uint8Array],
        ],
        [
          ...Object.entries(benignEntries),
          [`${Array.from({ length: 33 }, (_, i) => `d${i}`).join("/")}/leaf.xml`, enc.encode("<x/>")] as [
            string,
            Uint8Array,
          ],
        ],
      ]) {
        const collidingZip = zipSync(Object.fromEntries(collidingEntries), { level: 0 });
        const collidingRes = await postImport(collidingZip);
        expect(collidingRes.status).toBe(400);
        expect(collidingRes.body.error?.code).toBe("base.xlsx_unsafe");
      }

      // Round 3 Fix 2: valid 2-row workbooks whose final ZIP entry uses a 12-byte unsigned OR
      // 16-byte signed data descriptor both inflate directly from validated CD/LFH slices and import cleanly.
      const twoRowSheet = enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Note</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Row1</t></is></c><c r="B2" t="inlineStr"><is><t>First</t></is></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Row2</t></is></c><c r="B3" t="inlineStr"><is><t>Second</t></is></c></row></sheetData></worksheet>',
      );
      const ddEntries: [string, Uint8Array][] = [
        ["[Content_Types].xml", benignEntries["[Content_Types].xml"] as Uint8Array],
        ["_rels/.rels", benignEntries["_rels/.rels"] as Uint8Array],
        ["xl/workbook.xml", benignEntries["xl/workbook.xml"] as Uint8Array],
        ["xl/_rels/workbook.xml.rels", benignEntries["xl/_rels/workbook.xml.rels"] as Uint8Array],
        ["xl/worksheets/sheet1.xml", twoRowSheet],
      ];
      for (const signed of [false, true]) {
        const ddZip = makeZipWithDataDescriptorOnLastEntry(ddEntries, signed);
        expect(await parseXlsxBuffer(ddZip)).toEqual([
          ["Name", "Note"],
          ["Row1", "First"],
          ["Row2", "Second"],
        ]);
        const ddRes = await postImport(ddZip);
        expect(ddRes.status).toBe(200);
      }

      // Oversized/spoofed <mergeCell> payloads rejected before ExcelJS xlsx.load runs
      for (const badMerge of [
        '<mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells count="1"><mergeCell data-ref="A1:A1" ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells count="1"><mergeCell xmlns:x="urn:x" x:ref="A1:B2" ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells count="1"><mergeCell foo=\'ref="A1:A1"\' ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells count="1"><mergeCell foo="a>b" ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells count="1"><mergeCell ref="A1:A1" ref="A1:XFD1048576"/></mergeCells>',
      ]) {
        const mergeBombRes = await postImport(makeSheetZip(badMerge));
        expect(mergeBombRes.status).toBe(400);
        expect(mergeBombRes.body.error?.code).toBe("base.xlsx_unsafe");
      }

      // Non-anchored worksheet XML entry carrying an oversized mergeCell is rejected
      const nonAnchoredMergeBomb = makeSheetZip("", {
        "foo/xl/worksheets/sheet2.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells></worksheet>',
        ),
      });
      const nonAnchoredRes = await postImport(nonAnchoredMergeBomb);
      expect(nonAnchoredRes.status).toBe(400);
      expect(nonAnchoredRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Worksheet referenced through workbook.xml.rels outside xl/worksheets/ is still mergeCell-validated
      const relTargetMergeBomb = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
        ),
        "xl/_rels/workbook.xml.rels": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="custom/altSheet.xml"/></Relationships>',
        ),
        "xl/custom/altSheet.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells></worksheet>',
        ),
      });
      const relTargetRes = await postImport(relTargetMergeBomb);
      expect(relTargetRes.status).toBe(400);
      expect(relTargetRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Minor 8 regression: unrelated customXml part containing non-worksheet <mergeCell> imports cleanly
      const customXmlValid = makeSheetZip("", {
        "customXml/item1.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><root xmlns:app="urn:example"><app:mergeCell/><mergeCell ref="A1:XFD1048576"/></root>',
        ),
      });
      const customXmlRes = await postImport(customXmlValid);
      expect(customXmlRes.status).toBe(200);

      // Exceeding the <mergeCell> count cap (> 256 small disjoint merges) is rejected
      const manyMerges = Array.from(
        { length: 257 },
        (_, idx) => `<mergeCell ref="A${idx + 2}:B${idx + 2}"/>`,
      ).join("");
      const manyMergesRes = await postImport(
        makeSheetZip(`<mergeCells count="257">${manyMerges}</mergeCells>`),
      );
      expect(manyMergesRes.status).toBe(400);
      expect(manyMergesRes.body.error?.code).toBe("base.xlsx_unsafe");

      // Minor 7 regression: XML comment opener "<!--" split right at chunk boundary before ">" + oversized mergeCell
      const fullComment = '<!--><mergeCell ref="A1:XFD1048576"/> -->';
      const wholeScan = scanMergeCellRefs(fullComment, { tail: "", mode: "normal" }, true);
      expect(wholeScan.invalid).toBe(false);
      expect(wholeScan.refs).toEqual([]);

      const splitPart1 = scanMergeCellRefs("<!--", { tail: "", mode: "normal" }, false);
      expect(splitPart1.invalid).toBe(false);
      expect(splitPart1.state.tail).toBe("");
      const splitPart2 = scanMergeCellRefs('><mergeCell ref="A1:XFD1048576"/> -->', splitPart1.state, true);
      expect(splitPart2.invalid).toBe(false);
      expect(splitPart2.refs).toEqual([]);

      // Also verify split after "<!---" followed by ">" does not falsely close the comment
      const threeDash1 = scanMergeCellRefs("<!---", { tail: "", mode: "normal" }, false);
      expect(threeDash1.state.tail).toBe("-");
      const threeDash2 = scanMergeCellRefs('><mergeCell ref="A1:XFD1048576"/> -->', threeDash1.state, true);
      expect(threeDash2.invalid).toBe(false);
      expect(threeDash2.refs).toEqual([]);

      // Full streaming XLSX import with "<!--" ending at the exact 4096-byte ZIP push chunk boundary
      const commentSnippet = '<!--><mergeCell ref="A1:XFD1048576"/> -->';
      const probeZip = makeSheetZip(commentSnippet);
      const probeIdx = Buffer.from(probeZip).indexOf(Buffer.from("<!--"));
      expect(probeIdx).toBeGreaterThan(0);
      const exactPad = (4096 - ((probeIdx + 4) % 4096)) % 4096;
      const boundaryCommentZip = makeSheetZip(`${" ".repeat(exactPad)}${commentSnippet}`);
      const exactIdx = Buffer.from(boundaryCommentZip).indexOf(Buffer.from("<!--"));
      expect((exactIdx + 4) % 4096).toBe(0);
      const boundaryCommentRes = await postImport(boundaryCommentZip);
      expect(boundaryCommentRes.status).toBe(200);

      // Small valid merged cell ranges import cleanly
      const extraAttrValid = makeSheetZip(
        '<mergeCells count="1"><mergeCell data-ref="ignored" ref="A2:B2"/></mergeCells>',
      );
      const extraAttrRes = await postImport(extraAttrValid, "application/octet-stream");
      expect(extraAttrRes.status).toBe(200);

      const smallMergeWb = new ExcelJS.Workbook();
      const smSheet = smallMergeWb.addWorksheet("Merged");
      smSheet.addRow(["Name", "Note"]);
      smSheet.addRow(["Valid Row", "Ok"]);
      smSheet.mergeCells("A2:B2");
      const smBuf = new Uint8Array((await smallMergeWb.xlsx.writeBuffer()) as ArrayBuffer);
      const smRes = await postImport(smBuf);
      expect(smRes.status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves data columns wider than row 1 header by padding deterministic fallback column names",
    async () => {
      const ana = await signedIn(server, "Ana", email("ragged"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Ragged XLSX Lab");
      const api = basesApi(ana.browser);

      // Row 1 only defines A1="Name" (B1 empty), while row 2 has A2="Venda" and B2=1250.
      const wb = new ExcelJS.Workbook();
      const wsSheet = wb.addWorksheet("Ragged");
      wsSheet.getCell("A1").value = "Name";
      wsSheet.getCell("A2").value = "Venda";
      wsSheet.getCell("B2").value = 1250;
      const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      const createRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/import.xlsx?title=${encodeURIComponent("Ragged Import")}`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(bytes),
        },
      );
      expect(createRes.status).toBe(201);
      const created = (await body(createRes)) as {
        id: string;
        tables: { id: string; defs: { id: string; name: string; type: string }[]; titlePropId: string }[];
      };
      const tbl = created.tables[0];
      if (!tbl) throw new Error("missing table");
      expect(tbl.defs.map((d) => d.name)).toEqual(["Name", "Column 2"]);
      const col2 = tbl.defs.find((d) => d.name === "Column 2");
      expect(col2?.type).toBe("number");

      const queried = await api.query(ws, created.id, tbl.id);
      expect(queried.total).toBe(1);
      expect(queried.rows[0]?.props[tbl.titlePropId]).toBe("Venda");
      expect(queried.rows[0]?.props[col2?.id ?? ""]).toBe(1250);
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves falsy ExcelJS formula results (0 and false) while keeping empty/error formulas blank",
    async () => {
      const ana = await signedIn(server, "Ana", email("formula"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Formula XLSX Lab");
      const api = basesApi(ana.browser);

      const wb = new ExcelJS.Workbook();
      const wsSheet = wb.addWorksheet("Formulas");
      wsSheet.addRow(["Name", "Delta", "Passed", "Missing", "Broken"]);
      wsSheet.getCell("A2").value = "ZeroCase";
      wsSheet.getCell("B2").value = { formula: "1-1", result: 0 };
      wsSheet.getCell("C2").value = { formula: "1=2", result: false };
      wsSheet.getCell("D2").value = { formula: "SUM(Z1:Z2)" };
      wsSheet.getCell("E2").value = { formula: "1/0", result: { error: "#DIV/0!" } };
      wsSheet.getCell("A3").value = "PosCase";
      wsSheet.getCell("B3").value = { formula: "2+3", result: 5 };
      wsSheet.getCell("C3").value = { formula: "1=1", result: true };
      wsSheet.getCell("D3").value = { formula: "SUM(Z1:Z2)" };
      wsSheet.getCell("E3").value = { formula: "1/0", result: { error: "#DIV/0!" } };
      const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      const grid = await parseXlsxGrid(bytes);
      expect(grid.rows[0]?.[1]).toEqual({ kind: "number", text: "0", numberValue: 0 });
      expect(grid.rows[0]?.[2]).toEqual({ kind: "boolean", text: "false", booleanValue: false });
      expect(grid.rows[0]?.[3]).toEqual({ kind: "empty", text: "" });
      expect(grid.rows[0]?.[4]).toEqual({ kind: "empty", text: "" });

      const createRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/import.xlsx?title=${encodeURIComponent("Formula Results")}`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(bytes),
        },
      );
      expect(createRes.status).toBe(201);
      const created = (await body(createRes)) as {
        id: string;
        tables: { id: string; defs: { id: string; name: string; type: string }[]; titlePropId: string }[];
      };
      const tbl = created.tables[0];
      if (!tbl) throw new Error("missing table");
      const deltaDef = tbl.defs.find((d) => d.name === "Delta");
      const passedDef = tbl.defs.find((d) => d.name === "Passed");
      const missingDef = tbl.defs.find((d) => d.name === "Missing");
      const brokenDef = tbl.defs.find((d) => d.name === "Broken");
      expect(deltaDef?.type).toBe("number");
      expect(passedDef?.type).toBe("checkbox");

      const queried = await api.query(ws, created.id, tbl.id);
      const zeroRow = queried.rows.find((r) => r.props[tbl.titlePropId] === "ZeroCase");
      const posRow = queried.rows.find((r) => r.props[tbl.titlePropId] === "PosCase");
      expect(zeroRow?.props[deltaDef?.id ?? ""]).toBe(0);
      expect(zeroRow?.props[passedDef?.id ?? ""]).toBe(false);
      expect(zeroRow?.props[missingDef?.id ?? ""]).toBeUndefined();
      expect(zeroRow?.props[brokenDef?.id ?? ""]).toBeUndefined();
      expect(posRow?.props[deltaDef?.id ?? ""]).toBe(5);
      expect(posRow?.props[passedDef?.id ?? ""]).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "prevents trimmed header + missing fallback column collision and rejects explicit duplicate headers",
    async () => {
      const ana = await signedIn(server, "Ana", email("dupcol"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Duplicate Header Lab");
      const api = basesApi(ana.browser);

      const base = await api.create(ws, { title: "Collision Base" });
      const table = base.tables[0];
      if (!table) throw new Error("missing table");
      const updatedTable = await api.saveSchema(ws, base.id, table.id, {
        parentVersion: table.schemaVersion,
        defs: [...table.defs, { id: "col2_prop", name: "Column 2", type: "text" }],
      });

      // Exact regression: A1=" Column 2 ", A2="Original", B1 missing, B2="Substituto"
      // Must NOT synthesize "Column 2" for B and overwrite A's "Original" value.
      const wb = new ExcelJS.Workbook();
      const wsSheet = wb.addWorksheet("Trimmed");
      wsSheet.getCell("A1").value = " Column 2 ";
      wsSheet.getCell("A2").value = "Original";
      wsSheet.getCell("B2").value = "Substituto";
      const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      const importRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${updatedTable.id}/import.xlsx`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(bytes),
        },
      );
      expect(importRes.status).toBe(200);
      const imported = (await body(importRes)) as {
        created: number;
        skipped: number;
        addedProps: string[];
        table: { defs: { id: string; name: string }[] };
      };
      expect(imported.created).toBe(1);
      expect(imported.skipped).toBe(0);
      expect(imported.addedProps).toHaveLength(1);
      const extraCol = imported.table.defs.find((d) => d.id === imported.addedProps[0]);
      expect(extraCol?.name).toBe("Column 2 2");

      const queried = await api.query(ws, base.id, updatedTable.id);
      expect(queried.total).toBe(1);
      expect(queried.rows[0]?.props.col2_prop).toBe("Original");
      expect(queried.rows[0]?.props[extraCol?.id ?? ""]).toBe("Substituto");

      // Explicit duplicate headers mapping to the same existing property must be rejected with 400.
      const dupWb = new ExcelJS.Workbook();
      const dupSheet = dupWb.addWorksheet("Dup");
      dupSheet.addRow(["Name", " Column 2 ", "Column 2"]);
      dupSheet.addRow(["Blocked", "First", "Second"]);
      const dupBytes = new Uint8Array((await dupWb.xlsx.writeBuffer()) as ArrayBuffer);
      const dupRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${base.id}/tables/${updatedTable.id}/import.xlsx`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(dupBytes),
        },
      );
      expect(dupRes.status).toBe(400);
      const dupBody = (await body(dupRes)) as { error?: { code?: string } };
      expect(dupBody.error?.code).toBe("base.xlsx_duplicate_column");
      expect((await api.query(ws, base.id, updatedTable.id)).total).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "runs multi-page CSV and XLSX exports inside a single REPEATABLE READ READ ONLY snapshot transaction",
    async () => {
      const ana = await signedIn(server, "Ana", email("snap"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Export Snapshot Lab");
      const api = basesApi(ana.browser);

      const base = await api.create(ws, { title: "MultiPage Export" });
      const tableMeta = base.tables[0];
      if (!tableMeta) throw new Error("missing table");

      const [tableRow] = await server.deps.db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, tableMeta.id));
      if (!tableRow) throw new Error("missing table row");

      // Seed 520 rows (> 500 page size) so both exportCsv and exportXlsx span 2 paginated queryRows calls.
      const actor = { type: "person" as const, id: ana.user.id };
      await importRows(server.deps, tableRow, {
        defs: null,
        rows: () =>
          Array.from({ length: 520 }, (_, i) => ({
            [tableRow.titlePropId]: `Row-${String(i + 1).padStart(4, "0")}`,
          })),
        actor,
      });

      const txConfigs: unknown[] = [];
      const proxiedDb = new Proxy(server.deps.db, {
        get(target, prop) {
          if (prop === "transaction") {
            return (
              fn: Parameters<typeof target.transaction>[0],
              config?: Parameters<typeof target.transaction>[1],
            ) => {
              txConfigs.push(config);
              return target.transaction(fn, config);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const spyDeps = { ...server.deps, db: proxiedDb };

      const dbRow = await databaseById(server.deps.db, ws, base.id);
      expect(dbRow.title).toBe("MultiPage Export");

      const csvOut = await exportCsv(spyDeps, tableRow, null, actor);
      const csvLines = csvOut.csv.split("\r\n");
      expect(csvLines).toHaveLength(521);
      expect(new Set(csvLines.slice(1)).size).toBe(520);

      const xlsxOut = await exportXlsx(spyDeps, tableRow, null, actor);
      const parsedXlsx = await parseXlsxBuffer(xlsxOut.bytes);
      expect(parsedXlsx).toHaveLength(521);
      expect(new Set(parsedXlsx.slice(1).map((r) => r[0])).size).toBe(520);

      // Exactly one REPEATABLE READ READ ONLY snapshot transaction per export.
      expect(txConfigs).toEqual([
        { isolationLevel: "repeatable read", accessMode: "read only" },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ]);

      // Fix 4 regression: schema + view config are loaded INSIDE the REPEATABLE READ READ ONLY
      // transaction snapshot, so passing a stale pre-deletion table/view snapshot never emits headers
      // for a deleted column with blank values.
      const schemaBase = await api.create(ws, { title: "Snapshot Schema Base" });
      const schemaTblMeta = schemaBase.tables[0];
      const schemaViewMeta = schemaBase.views[0];
      if (!schemaTblMeta || !schemaViewMeta) throw new Error("missing schema base table/view");

      const withCols = await api.saveSchema(ws, schemaBase.id, schemaTblMeta.id, {
        parentVersion: schemaTblMeta.schemaVersion,
        defs: [
          ...schemaTblMeta.defs,
          { id: "keep_col", name: "Keep", type: "text" },
          { id: "obsolete_col", name: "Obsolete", type: "text" },
        ],
      });
      await api.createRow(ws, schemaBase.id, withCols.id, {
        props: { [withCols.titlePropId]: "Item 1", keep_col: "Stay", obsolete_col: "Gone" },
      });

      // Capture pre-deletion table & view rows (still containing "Obsolete")
      const [staleTableRow] = await server.deps.db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, withCols.id));
      const [staleViewRow] = await server.deps.db
        .select()
        .from(schema.dbViews)
        .where(eq(schema.dbViews.id, schemaViewMeta.id));
      if (!staleTableRow || !staleViewRow) throw new Error("missing stale rows");

      // Delete "Obsolete" column before the export's REPEATABLE READ transaction opens
      await api.saveSchema(ws, schemaBase.id, withCols.id, {
        parentVersion: withCols.schemaVersion,
        defs: withCols.defs.filter((d) => d.id !== "obsolete_col"),
      });

      const freshCsv = await exportCsv(server.deps, staleTableRow, staleViewRow, actor);
      expect(freshCsv.csv).toBe("Name,Keep\r\nItem 1,Stay");

      const freshXlsx = await exportXlsx(server.deps, staleTableRow, staleViewRow, actor);
      expect(await parseXlsxBuffer(freshXlsx.bytes)).toEqual([
        ["Name", "Keep"],
        ["Item 1", "Stay"],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "truncates filenames by code points, parses quoted semicolons in numFmt, preserves case-sensitive text columns, and sanitizes edge-apostrophe sheet names",
    async () => {
      // Quick Win 4: code-point-safe filename truncation never splits astral surrogate pairs
      const astralTitle = `${"a".repeat(79)}𠀀extra`;
      const stem = exportBaseName(astralTitle);
      expect(stem).toBe(`${"a".repeat(79)}𠀀`);
      expect(Array.from(stem)).toHaveLength(80);
      expect(() => encodeURIComponent(`${stem}.xlsx`)).not.toThrow();

      // Quick Win 5: quoted semicolons and escapes in numFmt keep time tokens intact
      expect(numFmtHasTime('"Dia; "yyyy-mm-dd hh:mm:ss')).toBe(true);
      expect(numFmtHasTime('"Dia; "yyyy-mm-dd')).toBe(false);
      expect(numFmtHasTime("yyyy\\;mm-dd hh:mm")).toBe(true);
      expect(numFmtHasTime("yyyy_;mm-dd hh:mm")).toBe(true);
      expect(numFmtHasTime('"hours; "yyyy-mm-dd')).toBe(false);
      expect(numFmtHasTime("yyyy-mm-dd\\\\;hh:mm:ss")).toBe(false);

      // Quick Win 7 + Round 2 Fix 7: single-pass edge whitespace + apostrophe stripping and
      // whole-code-point UTF-16 truncation within 31 code units (never splitting surrogate pairs)
      expect(safeExcelSheetName("' 'Resumo' '")).toBe("Resumo");
      expect(safeExcelSheetName("O'Brien")).toBe("O'Brien");
      expect(safeExcelSheetName("' 'History' '")).toBe("History (1)");
      expect(safeExcelSheetName("'   '")).toBe("Data");
      expect(safeExcelSheetName(`${"a".repeat(29)} 'b`)).toBe("a".repeat(29));
      const astralSheet30 = `${"a".repeat(30)}𠀀`;
      const safeAstral30 = safeExcelSheetName(astralSheet30);
      expect(safeAstral30).toBe("a".repeat(30));
      expect(safeAstral30.length).toBeLessThanOrEqual(31);
      expect(safeAstral30.includes("\uFFFD")).toBe(false);
      // 29 ASCII + 2 UTF-16 code units = exact 31 code units fits intact
      expect(safeExcelSheetName(`${"a".repeat(29)}𠀀`)).toBe(`${"a".repeat(29)}𠀀`);
      // Round-trip 30 ASCII + astral sheet name through ExcelJS without producing \uFFFD
      const astralWb = new ExcelJS.Workbook();
      astralWb.addWorksheet(safeAstral30).addRow(["Name"]);
      const astralRoundTrip = new ExcelJS.Workbook();
      await astralRoundTrip.xlsx.load((await astralWb.xlsx.writeBuffer()) as ArrayBuffer);
      expect(astralRoundTrip.worksheets[0]?.name).toBe("a".repeat(30));
      expect(astralRoundTrip.worksheets[0]?.name.includes("\uFFFD")).toBe(false);

      const ana = await signedIn(server, "Ana", email("quickwins"));
      const { workspaceId: ws } = await seedWorkspace(server, ana, "Quick Wins Lab");
      const api = basesApi(ana.browser);

      // End-to-end HTTP export with 79 ASCII chars + astral ideograph succeeds (no URIError in Content-Disposition)
      const astralBase = await api.create(ws, { title: astralTitle });
      const astralTbl = astralBase.tables[0];
      if (!astralTbl) throw new Error("missing astral table");
      const dlRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/${astralBase.id}/tables/${astralTbl.id}/export.xlsx`,
      );
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-disposition")).toContain("filename*=UTF-8''");

      // Quick Win 5 + Quick Win 6 end-to-end XLSX import:
      // - midnight Date with `"Dia; "yyyy-mm-dd hh:mm:ss` keeps `withTime: true`
      // - repeated strings differing only by case ("SKU-A" vs "sku-a") stay "text" (not "select")
      const wb = new ExcelJS.Workbook();
      const sheet = wb.addWorksheet("Cases");
      sheet.addRow(["Name", "Timestamp", "Code"]);
      const midnight = new Date(Date.UTC(2026, 4, 15, 0, 0, 0));
      const sampleRows: [string, Date, string][] = [
        ["R1", midnight, "SKU-A"],
        ["R2", midnight, "sku-a"],
        ["R3", midnight, "SKU-A"],
        ["R4", midnight, "sku-a"],
      ];
      for (const [name, dt, code] of sampleRows) {
        const added = sheet.addRow([name, dt, code]);
        added.getCell(2).numFmt = '"Dia; "yyyy-mm-dd hh:mm:ss';
      }
      const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);

      const createRes = await ana.browser.fetch(
        `/api/v1/workspaces/${ws}/bases/import.xlsx?title=${encodeURIComponent("Case And Fmt")}`,
        {
          method: "POST",
          headers: { "content-type": XLSX_MIME },
          body: new Uint8Array(bytes),
        },
      );
      expect(createRes.status).toBe(201);
      const created = (await body(createRes)) as {
        id: string;
        tables: {
          id: string;
          defs: { id: string; name: string; type: string; withTime?: boolean }[];
          titlePropId: string;
        }[];
      };
      const tbl = created.tables[0];
      if (!tbl) throw new Error("missing table");
      const tsDef = tbl.defs.find((d) => d.name === "Timestamp");
      const codeDef = tbl.defs.find((d) => d.name === "Code");
      expect(tsDef?.type).toBe("date");
      expect(tsDef?.withTime).toBe(true);
      expect(codeDef?.type).toBe("text");

      const queried = await api.query(ws, created.id, tbl.id);
      const byName = new Map(queried.rows.map((r) => [String(r.props[tbl.titlePropId]), r.props]));
      expect(byName.get("R1")?.[codeDef?.id ?? ""]).toBe("SKU-A");
      expect(byName.get("R2")?.[codeDef?.id ?? ""]).toBe("sku-a");
      expect(byName.get("R1")?.[tsDef?.id ?? ""]).toEqual({ start: "2026-05-15T00:00:00.000Z" });
    },
    SERVER_TEST_MS,
  );
});

test(
  "XLSX import reports skipped cell row, column and reason while preserving skipped count",
  async () => {
    const ana = await signedIn(server, "Ana", email("diag"));
    const { workspaceId } = await seedWorkspace(server, ana, "XLSX diagnostics");
    const api = basesApi(ana.browser);
    const base = await api.create(workspaceId, { title: "XLSX diagnostics" });
    const table = base.tables[0];
    if (!table) throw new Error("no table");
    const saved = await api.saveSchema(workspaceId, base.id, table.id, {
      parentVersion: table.schemaVersion,
      defs: [...table.defs, { id: "amount", name: "Amount", type: "number" }],
    });
    const [tableRow] = await server.deps.db
      .select()
      .from(schema.dbTables)
      .where(eq(schema.dbTables.id, saved.id));
    if (!tableRow) throw new Error("no table row");
    const bytes = await makeWorkbookBytes([
      ["Name", "Amount"],
      ["Good", 2],
      ["Bad", "nope"],
      ["Also", 3],
      ["Worse", "?"],
    ]);
    const out = await importXlsx(server.deps, tableRow, bytes, { type: "person", id: ana.user.id });
    expect(out.skipped).toBe(2);
    expect(out.skippedCells).toEqual([
      { row: 3, column: "Amount", reason: "invalid" },
      { row: 5, column: "Amount", reason: "invalid" },
    ]);
    const httpRes = await ana.browser.fetch(
      `/api/v1/workspaces/${workspaceId}/bases/${base.id}/tables/${saved.id}/import.xlsx`,
      {
        method: "POST",
        headers: { "content-type": XLSX_MIME },
        body: new Uint8Array(bytes),
      },
    );
    expect(httpRes.status).toBe(200);
    const httpOut = (await body(httpRes)) as {
      skipped: number;
      skippedCells?: { row: number; column: string; reason: string }[];
    };
    expect(httpOut.skipped).toBe(2);
    expect(httpOut.skippedCells).toEqual([
      { row: 3, column: "Amount", reason: "invalid" },
      { row: 5, column: "Amount", reason: "invalid" },
    ]);

    // A blank row before the failing row keeps the real Excel row number in skippedCells.
    const blankWb = new ExcelJS.Workbook();
    const blankSheet = blankWb.addWorksheet("BlankRow");
    blankSheet.getCell("A1").value = "Name";
    blankSheet.getCell("B1").value = "Amount";
    // row 2 is intentionally left empty
    blankSheet.getCell("A3").value = "Bad";
    blankSheet.getCell("B3").value = "nope";
    const blankBytes = new Uint8Array((await blankWb.xlsx.writeBuffer()) as ArrayBuffer);
    const blankOut = await importXlsx(server.deps, tableRow, blankBytes, {
      type: "person",
      id: ana.user.id,
    });
    expect(blankOut.skipped).toBe(1);
    expect(blankOut.skippedCells).toEqual([{ row: 3, column: "Amount", reason: "invalid" }]);

    const many = await makeWorkbookBytes([
      ["Name", "Amount"],
      ...Array.from({ length: 60 }, (_, i) => [`Row ${i}`, "bad"]),
    ]);
    const capped = await importXlsx(server.deps, tableRow, many, { type: "person", id: ana.user.id });
    expect(capped.skipped).toBe(60);
    expect(capped.skippedCells).toHaveLength(50);
    expect(capped.skippedCells?.at(-1)).toEqual({ row: 51, column: "Amount", reason: "invalid" });
  },
  SERVER_TEST_MS,
);
