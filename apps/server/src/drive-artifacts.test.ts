// Real binary round-trip and Drive integration tests for PDF, DOCX, PPTX, and XLSX artifact generation.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FileDetail } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { SNIFF_BYTES, sniffType } from "@vanr/engine/file-type";
import { eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../test/harness";
import { memberOf, seedChannel, seedWorkspace } from "../test/seed";
import { seedAgent, toolRun, undo } from "../test/tool-run";
import { wikiApi } from "../test/wiki-api";
import { ARTIFACT_MIME, type ArtifactSpec, artifactFileName, generateArtifact } from "./drive-artifacts";
import { HttpError } from "./http";
import { CODE_MODE_ALLOWLIST } from "./runtime/code-mode/tool";
import { DRAFT_REFUSAL } from "./runtime/tools";
import type { RunningServer } from "./server";

const decoder = new TextDecoder("utf-8");

describe("drive-artifacts pure binary writers", () => {
  test("PDF embeds Unicode font and round-trips PT-BR accents, λ, €, —, tables, and pagination via unpdf", async () => {
    const tableRows = Array.from({ length: 38 }, (_, i) => [
      `Item ${i + 1}`,
      `Descrição ação #${i + 1} (λ=${i})`,
      `€ ${(i + 1) * 12.5}`,
    ]);
    const spec: ArtifactSpec = {
      format: "pdf",
      title: "Relatório Trimestral — Ação λ €",
      subtitle: "São Paulo · Revisão Técnica α β γ",
      author: "Vanr QA",
      pageSize: "a4",
      blocks: [
        { type: "heading", level: 1, text: "1. Visão Geral — Produção" },
        {
          type: "paragraph",
          text: "Resumo executivo com acentuação completa: ação, coração, órgão, € 1.250,00 e parâmetro λ = 0.42. Unmapped glyph fallback test: 🚀.",
        },
        {
          type: "bullets",
          items: ["Primeiro tópico com ênfase em automação", "Segundo tópico com símbolo grego λ e moeda €"],
        },
        { type: "heading", level: 2, text: "2. Tabela Paginada" },
        {
          type: "table",
          headers: ["Código", "Descrição", "Valor"],
          rows: tableRows,
        },
      ],
    };

    const artifact = await generateArtifact(spec, { fileName: "../../relatorio-q1" });
    expect(artifact.fileName).toBe("relatorio-q1.pdf");
    expect(artifact.contentType).toBe(ARTIFACT_MIME.pdf);
    expect(decoder.decode(artifact.bytes.subarray(0, 5))).toBe("%PDF-");
    expect(sniffType(artifact.bytes.subarray(0, SNIFF_BYTES), artifact.fileName)).toBe(ARTIFACT_MIME.pdf);

    const pdf = await getDocumentProxy(new Uint8Array(artifact.bytes));
    expect(pdf.numPages).toBeGreaterThanOrEqual(2);
    const extracted = await extractText(pdf, { mergePages: true });
    expect(extracted.text).toContain("Relatório Trimestral — Ação λ €");
    expect(extracted.text).toContain("São Paulo");
    expect(extracted.text).toContain("parâmetro λ = 0.42");
    expect(extracted.text).toContain("Item 38");
    expect(extracted.text).toContain(`2 / ${pdf.numPages}`);
  });

  test("DOCX produces a valid OOXML package with title, headings, bullets, and table XML", async () => {
    const spec: ArtifactSpec = {
      format: "docx",
      title: "Proposta Comercial — Ação",
      subtitle: "Cliente: Acme Brasil",
      blocks: [
        { type: "heading", level: 1, text: "Escopo Técnico" },
        { type: "paragraph", text: "Entregáveis previstos com índice λ e orçamento em €." },
        { type: "bullets", items: ["Fase 1: diagnóstico", "Fase 2: implantação"] },
        {
          type: "table",
          headers: ["Etapa", "Prazo"],
          rows: [
            ["Diagnóstico", "2 semanas"],
            ["Implantação", "4 semanas"],
          ],
        },
      ],
    };

    const artifact = await generateArtifact(spec);
    expect(artifact.fileName.endsWith(".docx")).toBe(true);
    expect(artifact.bytes[0]).toBe(0x50);
    expect(artifact.bytes[1]).toBe(0x4b);
    expect(sniffType(artifact.bytes.subarray(0, SNIFF_BYTES), artifact.fileName)).toBe(ARTIFACT_MIME.docx);

    const zip = unzipSync(artifact.bytes);
    expect(zip["[Content_Types].xml"]).toBeDefined();
    expect(zip["word/document.xml"]).toBeDefined();
    const xml = decoder.decode(zip["word/document.xml"]);
    expect(xml).toContain("Proposta Comercial — Ação");
    expect(xml).toContain("índice λ e orçamento em €");
    expect(xml).toContain("Fase 2: implantação");
    expect(xml).toContain("4 semanas");
  });

  test("PPTX produces a valid OOXML presentation with slides, bullets, tables, and speaker notes", async () => {
    const spec: ArtifactSpec = {
      format: "pptx",
      title: "Revisão Executiva Q4",
      subtitle: "Indicadores chave",
      slides: [
        {
          title: "Destaques de Receita",
          bullets: ["Receita recorrente cresceu 32%", "Fator λ estabilizado em € 98"],
          notes: "Enfatizar a expansão orgânica no trimestre.",
        },
        {
          title: "Resumo por Região",
          table: {
            headers: ["Região", "MRR"],
            rows: [
              ["Sudeste", "R$ 120k"],
              ["Sul", "R$ 65k"],
            ],
          },
          notes: "Destacar meta do Sul para o próximo semestre.",
        },
      ],
    };

    const artifact = await generateArtifact(spec);
    expect(artifact.fileName.endsWith(".pptx")).toBe(true);
    expect(sniffType(artifact.bytes.subarray(0, SNIFF_BYTES), artifact.fileName)).toBe(ARTIFACT_MIME.pptx);

    const zip = unzipSync(artifact.bytes);
    const slideFiles = Object.keys(zip).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k));
    expect(slideFiles.length).toBe(3); // cover + 2 content slides
    const allSlideXml = slideFiles.map((k) => decoder.decode(zip[k])).join("\n");
    expect(allSlideXml).toContain("Revisão Executiva Q4");
    expect(allSlideXml).toContain("Fator λ estabilizado em € 98");
    expect(allSlideXml).toContain("R$ 120k");

    const noteFiles = Object.keys(zip).filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k));
    expect(noteFiles.length).toBeGreaterThanOrEqual(2);
    const allNotesXml = noteFiles.map((k) => decoder.decode(zip[k])).join("\n");
    expect(allNotesXml).toContain("Enfatizar a expansão orgânica no trimestre.");
    expect(allNotesXml).toContain("Destacar meta do Sul para o próximo semestre.");
  });

  test("XLSX preserves typed rows, separates explicit formulas, and neutralizes formula injection strings", async () => {
    const spec: ArtifactSpec = {
      format: "xlsx",
      title: "Financeiro",
      sheets: [
        {
          name: "Sales/2026:Q1",
          columns: ["Item", "Qty", "Active", "Computed", "=HeaderInject"],
          rows: [
            [
              '=HYPERLINK("https://evil.example","Click")',
              10,
              true,
              { formula: "=B2*2" },
              "+cmd|'/C calc'!A0",
            ],
            ["-1+1", 25, false, { formula: "SUM(B2:B3)" }, "@SUM(1,1)"],
            ["-42", 5, true, null, "Plain text"],
          ],
        },
        {
          name: "Sales/2026:Q1",
          columns: ["Note"],
          rows: [["Duplicate name deduplicated"]],
        },
      ],
    };

    const artifact = await generateArtifact(spec);
    expect(artifact.fileName).toBe("Financeiro.xlsx");
    expect(sniffType(artifact.bytes.subarray(0, SNIFF_BYTES), artifact.fileName)).toBe(ARTIFACT_MIME.xlsx);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(
      artifact.bytes.buffer.slice(
        artifact.bytes.byteOffset,
        artifact.bytes.byteOffset + artifact.bytes.byteLength,
      ) as ArrayBuffer,
    );
    expect(wb.worksheets.map((ws) => ws.name)).toEqual(["Sales 2026 Q1", "Sales 2026 Q1 2"]);
    const ws = wb.worksheets[0];
    if (!ws) throw new Error("missing sheet");

    // Header formula-like text must be neutralized
    expect(ws.getRow(1).getCell(5).value).toBe("'=HeaderInject");

    // Untrusted plain string cells must be prefixed with apostrophe, NOT formulas
    expect(ws.getRow(2).getCell(1).value).toBe('\'=HYPERLINK("https://evil.example","Click")');
    expect(ws.getRow(2).getCell(5).value).toBe("'+cmd|'/C calc'!A0");
    expect(ws.getRow(3).getCell(1).value).toBe("'-1+1");
    expect(ws.getRow(3).getCell(5).value).toBe("'@SUM(1,1)");
    // Plain negative number string is safe
    expect(ws.getRow(4).getCell(1).value).toBe("-42");

    // Typed numbers & booleans preserved
    expect(ws.getRow(2).getCell(2).value).toBe(10);
    expect(ws.getRow(2).getCell(3).value).toBe(true);
    expect(ws.getRow(3).getCell(3).value).toBe(false);

    // Explicit formula cells stored as real formulas cleanly separate from plain strings
    expect(ws.getRow(2).getCell(4).value).toEqual({ formula: "B2*2" });
    expect(ws.getRow(3).getCell(4).value).toEqual({ formula: "SUM(B2:B3)" });

    // Reserved Excel worksheet name "History" (case-insensitive) is normalized and deduplicated cleanly
    const historyArtifact = await generateArtifact({
      format: "xlsx",
      title: "Audit Log",
      sheets: [
        { name: "History", columns: ["Event"], rows: [["Created"]] },
        { name: "history", columns: ["Event"], rows: [["Updated"]] },
      ],
    });
    const historyWb = new ExcelJS.Workbook();
    await historyWb.xlsx.load(
      historyArtifact.bytes.buffer.slice(
        historyArtifact.bytes.byteOffset,
        historyArtifact.bytes.byteOffset + historyArtifact.bytes.byteLength,
      ) as ArrayBuffer,
    );
    expect(historyWb.worksheets.map((s) => s.name)).toEqual(["History (1)", "history (1) 2"]);
    expect(historyWb.worksheets[0]?.getRow(2).getCell(1).value).toBe("Created");

    // Nested whitespace + apostrophes at sheet name edges are stripped in one pass while keeping internal apostrophes
    const quoteArtifact = await generateArtifact({
      format: "xlsx",
      title: "Apostrophes",
      sheets: [
        { name: "' 'Resumo' '", columns: ["Item"], rows: [["OK"]] },
        { name: "O'Brien", columns: ["Item"], rows: [["OK"]] },
        { name: "' 'History' '", columns: ["Item"], rows: [["OK"]] },
      ],
    });
    const quoteWb = new ExcelJS.Workbook();
    await quoteWb.xlsx.load(
      quoteArtifact.bytes.buffer.slice(
        quoteArtifact.bytes.byteOffset,
        quoteArtifact.bytes.byteOffset + quoteArtifact.bytes.byteLength,
      ) as ArrayBuffer,
    );
    expect(quoteWb.worksheets.map((s) => s.name)).toEqual(["Resumo", "O'Brien", "History (1)"]);

    // Whole-code-point UTF-16 truncation within 31 code units (including deduplication suffixes)
    // never splits an astral surrogate pair or produces U+FFFD when round-tripped through ExcelJS.
    const astralArtifact = await generateArtifact({
      format: "xlsx",
      title: "Astral Sheets",
      sheets: [
        { name: `${"a".repeat(30)}𠀀`, columns: ["Item"], rows: [["OK"]] },
        { name: `${"a".repeat(30)}𠀀`, columns: ["Item"], rows: [["OK"]] },
        { name: `${"b".repeat(28)}𠀀`, columns: ["Item"], rows: [["OK"]] },
        { name: `${"b".repeat(28)}𠀀`, columns: ["Item"], rows: [["OK"]] },
      ],
    });
    const astralWb = new ExcelJS.Workbook();
    await astralWb.xlsx.load(
      astralArtifact.bytes.buffer.slice(
        astralArtifact.bytes.byteOffset,
        astralArtifact.bytes.byteOffset + astralArtifact.bytes.byteLength,
      ) as ArrayBuffer,
    );
    const astralNames = astralWb.worksheets.map((s) => s.name);
    expect(astralNames).toEqual([
      "a".repeat(30),
      `${"a".repeat(29)} 2`,
      `${"b".repeat(28)}𠀀`,
      `${"b".repeat(28)} 2`,
    ]);
    for (const n of astralNames) {
      expect(n.length).toBeLessThanOrEqual(31);
      expect(n.includes("\uFFFD")).toBe(false);
    }
  });

  test("enforces strict bounds on pages, bytes, filenames, and invalid specs", async () => {
    expect(artifactFileName("pdf", "../../../evil/path.exe", "Fallback")).toBe("evil-path.exe.pdf");
    expect(artifactFileName("xlsx", "report.XLSX", "Fallback")).toBe("report.xlsx");

    // maxPages guard
    await expect(
      generateArtifact(
        {
          format: "pdf",
          title: "Too long",
          blocks: Array.from({ length: 60 }, (_, i) => ({
            type: "paragraph" as const,
            text: `Paragraph ${i}: ${"word ".repeat(35)}`,
          })),
        },
        { maxPages: 1 },
      ),
    ).rejects.toMatchObject({ status: 400, code: "artifact.too_many_pages" });

    // maxBytes guard (simulates MAX_UPLOAD_BYTES limit)
    await expect(
      generateArtifact(
        {
          format: "docx",
          title: "Size limit",
          blocks: [{ type: "paragraph", text: "Hello" }],
        },
        { maxBytes: 100 },
      ),
    ).rejects.toMatchObject({ status: 413, code: "file.too_large" });

    // NUL byte rejected
    await expect(
      generateArtifact({
        format: "docx",
        title: "Bad\u0000Title",
        blocks: [{ type: "paragraph", text: "ok" }],
      }),
    ).rejects.toBeInstanceOf(HttpError);

    // Too many slides rejected
    await expect(
      generateArtifact({
        format: "pptx",
        title: "Huge deck",
        slides: Array.from({ length: 101 }, (_, i) => ({ title: `Slide ${i + 1}` })),
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });

    // XML-1.0-disallowed control characters rejected (while \t, \n, \r remain valid)
    await expect(
      generateArtifact({
        format: "docx",
        title: "Bad control",
        blocks: [{ type: "paragraph", text: "A\u000BB" }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });
    await expect(
      generateArtifact({
        format: "xlsx",
        sheets: [{ name: "Data", columns: ["Col"], rows: [["A\u000CB"]] }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });
    const validControls = await generateArtifact({
      format: "docx",
      title: "Valid whitespace",
      blocks: [{ type: "paragraph", text: "Line1\tTabbed\r\nLine2" }],
    });
    expect(validControls.bytes.byteLength).toBeGreaterThan(0);

    // Table rows wider than headers/columns rejected across all 4 formats (shorter rows stay allowed)
    await expect(
      generateArtifact({
        format: "pdf",
        title: "Wide PDF row",
        blocks: [{ type: "table", headers: ["A", "B"], rows: [["1", "2", "3"]] }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });
    await expect(
      generateArtifact({
        format: "docx",
        title: "Wide DOCX row",
        blocks: [{ type: "table", headers: ["A"], rows: [["1", "2"]] }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });
    await expect(
      generateArtifact({
        format: "pptx",
        title: "Wide PPTX row",
        slides: [{ title: "S1", table: { headers: ["A"], rows: [["1", "2"]] } }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });
    await expect(
      generateArtifact({
        format: "xlsx",
        sheets: [{ name: "S1", columns: ["A"], rows: [["1", "2"]] }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.invalid_spec" });

    // Shorter rows continue to be accepted and padded cleanly
    const shortRowDocx = await generateArtifact({
      format: "docx",
      title: "Short row",
      blocks: [{ type: "table", headers: ["A", "B", "C"], rows: [["only-first"]] }],
    });
    expect(shortRowDocx.bytes.byteLength).toBeGreaterThan(0);

    // Empty-row table cell bomb (400 tables × 20 headers × 500 empty [] rows) rejected before allocation
    const emptyRows = Array.from({ length: 500 }, () => [] as string[]);
    const headers20 = Array.from({ length: 20 }, (_, i) => `H${i + 1}`);
    await expect(
      generateArtifact({
        format: "docx",
        title: "Cell bomb",
        blocks: Array.from({ length: 20 }, () => ({
          type: "table" as const,
          headers: headers20,
          rows: emptyRows,
        })),
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.too_many_cells" });

    // Single PDF table row exceeding usable page height (686pt on Letter) rejected cleanly
    const giantCell = Array.from({ length: 70 }, (_, i) => `Line ${i + 1}`).join("\n");
    await expect(
      generateArtifact({
        format: "pdf",
        title: "Tall table row",
        pageSize: "letter",
        blocks: [{ type: "table", headers: ["Col"], rows: [[giantCell]] }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.row_too_tall" });

    // Single PPTX table row (or header) exceeding continuation slide usable height rejected cleanly
    const tallPptxCell = `${"A\n".repeat(99)}A`;
    await expect(
      generateArtifact({
        format: "pptx",
        title: "Tall PPTX row",
        slides: [{ title: "Slide 1", table: { headers: ["Col"], rows: [[tallPptxCell]] } }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.row_too_tall" });
    await expect(
      generateArtifact({
        format: "pptx",
        title: "Tall PPTX header",
        slides: [{ title: "Slide 1", table: { headers: [`${"H\n".repeat(40)}H`], rows: [["ok"]] } }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.row_too_tall" });
  });

  test("PPTX splits overflowing slide tables across continuation slides and enforces total slide cap", async () => {
    // 35 rows below subtitle + bullets must paginate across continuation slides repeating the header
    const rows = Array.from({ length: 35 }, (_, i) => [`Row ${i + 1}`, `Value ${i + 1}`]);
    const artifact = await generateArtifact({
      format: "pptx",
      title: "Overflow Deck",
      slides: [
        {
          title: "Regional Metrics",
          subtitle: "Quarterly breakdown",
          bullets: ["Bullet one", "Bullet two"],
          table: { headers: ["Region", "Metric"], rows },
        },
      ],
    });
    const zip = unzipSync(artifact.bytes);
    const slideFiles = Object.keys(zip).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k));
    // Cover + original slide + at least 2 continuation slides
    expect(slideFiles.length).toBeGreaterThanOrEqual(4);
    const allSlideXml = slideFiles.map((k) => decoder.decode(zip[k])).join("\n");
    expect(allSlideXml).toContain("Regional Metrics (cont.)");
    expect(allSlideXml).toContain("Row 1");
    expect(allSlideXml).toContain("Row 35");

    // Pre-validation rejects decks whose continuation slides push total resulting slides past maxSlides (100)
    await expect(
      generateArtifact({
        format: "pptx",
        title: "Too Many Resulting Slides",
        slides: Array.from({ length: 40 }, (_, idx) => ({
          title: `Slide ${idx + 1}`,
          bullets: ["Context"],
          table: {
            headers: ["Col A", "Col B"],
            rows: Array.from({ length: 35 }, (_, r) => [`R${r + 1}`, `V${r + 1}`]),
          },
        })),
      }),
    ).rejects.toMatchObject({ status: 400, code: "artifact.too_many_slides" });
  });

  test("generate_drive_artifact is excluded from code_run read-only allowlist", () => {
    expect(CODE_MODE_ALLOWLIST.has("generate_drive_artifact")).toBe(false);
  });
});

describe("generate_drive_artifact server tool integration", () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await startTestServer();
  }, SERVER_TEST_MS);
  afterAll(() => server.stop(), SERVER_TEST_MS);

  let seq = 0;
  const email = (who: string) => `${who}${++seq}@drive-artifacts.test`;

  test(
    "creates real PDF/DOCX/PPTX/XLSX files in Drive, supports versioning/undo, and enforces channel & scope ACLs",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId: ws, general } = await seedWorkspace(server, ana, "Artifacts Lab");
      const beto = await memberOf(server, ws, "Beto", email("beto"));
      const lia = await seedAgent(server, ws, ana, { channels: [general] });
      const run = await toolRun(server, { workspaceId: ws, agent: lia, channelId: general, asker: beto });

      // 1. Draft mode refuses write tool
      const draftRes = await run.call(
        "generate_drive_artifact",
        {
          title: "Secret Draft",
          spec: { format: "pdf", title: "Secret", blocks: [{ type: "paragraph", text: "nope" }] },
        },
        { draftFor: beto.user.id },
      );
      expect(draftRes.content).toBe(DRAFT_REFUSAL);

      // 2. Generate all 4 formats in Drive
      const pdfRes = await run.call("generate_drive_artifact", {
        title: "Relatório Ação",
        spec: {
          format: "pdf",
          title: "Relatório Ação λ €",
          blocks: [{ type: "paragraph", text: "Conteúdo verificado em produção." }],
        },
      });
      expect(pdfRes.isError).toBe(false);
      expect(pdfRes.content).toContain("Created PDF");

      const docxRes = await run.call("generate_drive_artifact", {
        title: "Contrato",
        spec: { format: "docx", title: "Contrato", blocks: [{ type: "paragraph", text: "Cláusula 1" }] },
      });
      expect(docxRes.isError).toBe(false);

      const pptxRes = await run.call("generate_drive_artifact", {
        title: "Deck Q1",
        spec: { format: "pptx", title: "Deck Q1", slides: [{ title: "Slide 1", bullets: ["OK"] }] },
      });
      expect(pptxRes.isError).toBe(false);

      const xlsxRes = await run.call("generate_drive_artifact", {
        title: "Planilha Q1",
        spec: {
          format: "xlsx",
          sheets: [{ name: "Dados", columns: ["Nome", "Valor"], rows: [["=1+1", 42]] }],
        },
      });
      expect(xlsxRes.isError).toBe(false);

      // Read back PDF bytes through real Drive HTTP blob route and verify with unpdf
      const listed = await wikiApi(beto.browser).listFiles(ws);
      const pdfFile = listed.find((f) => f.title === "Relatório Ação");
      expect(pdfFile).toBeDefined();
      const blobRes = await beto.browser.fetch(
        `/api/v1/workspaces/${ws}/files/${pdfFile?.id}/blob?format=download`,
      );
      expect(blobRes.status).toBe(200);
      expect(blobRes.headers.get("content-type")).toBe(ARTIFACT_MIME.pdf);
      const pdfBytes = new Uint8Array(await blobRes.arrayBuffer());
      const parsedPdf = await getDocumentProxy(pdfBytes);
      const extracted = await extractText(parsedPdf, { mergePages: true });
      expect(extracted.text).toContain("Relatório Ação λ €");

      // 3. Versioning: save v2 with parentVersion=1, reject stale parentVersion=1, undo restores v1 bytes
      const v2 = await run.call("generate_drive_artifact", {
        title: "Relatório Ação v2",
        fileId: String(pdfFile?.id),
        parentVersion: 1,
        note: "Updated numbers",
        spec: {
          format: "pdf",
          title: "Relatório Ação v2",
          blocks: [{ type: "paragraph", text: "Versão dois." }],
        },
      });
      expect(v2.isError).toBe(false);
      expect(v2.content).toContain("Saved version 2");

      const stale = await run.call("generate_drive_artifact", {
        title: "Stale",
        fileId: String(pdfFile?.id),
        parentVersion: 1,
        spec: { format: "pdf", title: "Stale", blocks: [{ type: "paragraph", text: "stale" }] },
      });
      expect(stale.isError).toBe(true);

      const updAct = await run.action("file_updated");
      expect((await undo(beto, ws, updAct)).status).toBe(200);
      const detailAfterUndo = (await body(
        await beto.browser.fetch(`/api/v1/workspaces/${ws}/files/${pdfFile?.id}`),
      )) as FileDetail;
      expect(detailAfterUndo.version).toBe(3);

      // 4. Private channel visibility: artifact generated in private channel stays hidden from non-members
      const secretCh = await seedChannel(server, ws, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: secretCh, memberType: "agent", memberId: lia.id });
      const secretRun = await toolRun(server, {
        workspaceId: ws,
        agent: lia,
        channelId: secretCh,
        asker: ana,
      });
      const secretOut = await secretRun.call("generate_drive_artifact", {
        title: "Board Pack",
        spec: { format: "pdf", title: "Board Pack", blocks: [{ type: "paragraph", text: "Confidential" }] },
      });
      expect(secretOut.isError).toBe(false);
      expect((await wikiApi(beto.browser).listFiles(ws)).some((f) => f.title === "Board Pack")).toBe(false);
      expect((await wikiApi(ana.browser).listFiles(ws)).some((f) => f.title === "Board Pack")).toBe(true);

      // 5. Revoking drive:write blocks generate_drive_artifact
      await server.deps.db.delete(schema.agentGrants).where(eq(schema.agentGrants.agentId, lia.id));
      await server.deps.db
        .insert(schema.agentGrants)
        .values({ agentId: lia.id, workspaceId: ws, connectionId: "", scope: "drive:read" });
      const denied = await run.call("generate_drive_artifact", {
        title: "Denied",
        spec: { format: "pdf", title: "Denied", blocks: [{ type: "paragraph", text: "no write" }] },
      });
      expect(denied.isError).toBe(true);
      expect(denied.content).toContain("permission");
    },
    SERVER_TEST_MS,
  );
});
