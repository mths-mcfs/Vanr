// Drive binary artifact generator: structured declarative specs -> real PDF, DOCX, PPTX, and XLSX binaries
// stored through Vanr Drive's upload validation, blob storage, MIME sniffing, and file versioning.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fontkit from "@pdf-lib/fontkit";
import type { ActorRef } from "@vanr/contract";
import { protectCell } from "@vanr/engine/bases/csv";
import { SNIFF_BYTES, sniffType } from "@vanr/engine/file-type";
import { isStorable } from "@vanr/engine/props";
import {
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import ExcelJS from "exceljs";
import { unzlibSync } from "fflate";
import { PDFDocument, type PDFFont, type PDFPage, rgb } from "pdf-lib";
import PptxGenJS from "pptxgenjs";
import { z } from "zod";
import type { AppDeps } from "./context";
import {
  addVersion,
  createFile,
  type FileRow,
  type FileVersionRow,
  type Form,
  MAX_UPLOAD_BYTES,
  readFormFile,
  titleSchema,
} from "./drive";
import { HttpError } from "./http";

export const ARTIFACT_FORMATS = ["pdf", "docx", "pptx", "xlsx"] as const;
export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number];

export const ARTIFACT_MIME: Record<ArtifactFormat, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export const ARTIFACT_LIMITS = {
  maxBytes: Math.min(MAX_UPLOAD_BYTES, 20 * 1024 * 1024),
  maxTitleChars: 200,
  maxSubtitleChars: 300,
  maxFileNameChars: 255,
  maxBlocks: 400,
  maxPages: 100,
  maxSlides: 100,
  maxBullets: 100,
  maxTableRows: 500,
  maxTableCols: 20,
  maxSlideTableRows: 50,
  maxSlideTableCols: 12,
  maxSheets: 25,
  maxSheetRows: 20_000,
  maxSheetCols: 100,
  maxTotalCells: 100_000,
  maxTextChars: 20_000,
  maxCellChars: 4_000,
  maxFormulaChars: 500,
  maxTotalTextChars: 500_000,
} as const;

// XML 1.0 forbids U+0000-U+0008, U+000B, U+000C, U+000E-U+001F, U+FFFE, U+FFFF (tab, LF, and CR stay allowed).
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional XML 1.0 control character guard.
const DISALLOWED_XML_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;

const nonControlString = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      (value) => isStorable(value) && !DISALLOWED_XML_CONTROL.test(value),
      "Text contains disallowed XML control or invalid UTF-16 characters",
    );

const nonEmptyText = (max: number, label: string) =>
  nonControlString(max).refine((s) => s.trim().length > 0, `${label} cannot be empty`);

const docMeta = {
  title: nonEmptyText(ARTIFACT_LIMITS.maxTitleChars, "Title"),
  subtitle: nonControlString(ARTIFACT_LIMITS.maxSubtitleChars).optional(),
  author: nonControlString(120).optional(),
};

const tableFields = (maxCols: number, maxRows: number, maxCell: number) => ({
  headers: z.array(nonControlString(200)).min(1).max(maxCols),
  rows: z.array(z.array(nonControlString(maxCell)).max(maxCols)).max(maxRows),
});

export const documentBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("heading"),
      level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
      text: nonEmptyText(300, "Heading"),
    })
    .strict(),
  z.object({ type: z.literal("paragraph"), text: nonControlString(ARTIFACT_LIMITS.maxTextChars) }).strict(),
  z
    .object({
      type: z.literal("bullets"),
      items: z.array(nonControlString(2_000)).min(1).max(ARTIFACT_LIMITS.maxBullets),
    })
    .strict(),
  z
    .object({
      type: z.literal("table"),
      ...tableFields(
        ARTIFACT_LIMITS.maxTableCols,
        ARTIFACT_LIMITS.maxTableRows,
        ARTIFACT_LIMITS.maxCellChars,
      ),
    })
    .strict()
    .refine(
      (t) => t.rows.every((row) => row.length <= t.headers.length),
      "Table row has more cells than headers",
    ),
]);
export type DocumentBlock = z.infer<typeof documentBlockSchema>;

export const pdfSpecSchema = z
  .object({
    format: z.literal("pdf"),
    ...docMeta,
    pageSize: z.enum(["a4", "letter"]).default("a4"),
    blocks: z.array(documentBlockSchema).min(1).max(ARTIFACT_LIMITS.maxBlocks),
  })
  .strict();

export const docxSpecSchema = z
  .object({
    format: z.literal("docx"),
    ...docMeta,
    blocks: z.array(documentBlockSchema).min(1).max(ARTIFACT_LIMITS.maxBlocks),
  })
  .strict();

export const pptxSlideSchema = z
  .object({
    title: nonEmptyText(200, "Slide title"),
    subtitle: nonControlString(300).optional(),
    bullets: z.array(nonControlString(1_000)).max(ARTIFACT_LIMITS.maxBullets).optional(),
    table: z
      .object(tableFields(ARTIFACT_LIMITS.maxSlideTableCols, ARTIFACT_LIMITS.maxSlideTableRows, 500))
      .strict()
      .refine(
        (t) => t.rows.every((row) => row.length <= t.headers.length),
        "Slide table row has more cells than headers",
      )
      .optional(),
    notes: nonControlString(ARTIFACT_LIMITS.maxTextChars).optional(),
  })
  .strict();

export const pptxSpecSchema = z
  .object({
    format: z.literal("pptx"),
    ...docMeta,
    slides: z.array(pptxSlideSchema).min(1).max(ARTIFACT_LIMITS.maxSlides),
  })
  .strict();

const xlsxFormulaCellSchema = z
  .object({
    formula: nonControlString(ARTIFACT_LIMITS.maxFormulaChars).refine(
      (s) => s.trim().replace(/^=+/, "").length > 0,
      "Formula cannot be empty",
    ),
  })
  .strict();

export const xlsxCellSchema = z.union([
  nonControlString(ARTIFACT_LIMITS.maxCellChars),
  z.number().finite(),
  z.boolean(),
  z.null(),
  xlsxFormulaCellSchema,
]);
export type XlsxCellInput = z.infer<typeof xlsxCellSchema>;

export const xlsxSheetSchema = z
  .object({
    name: nonEmptyText(80, "Sheet name"),
    columns: z.array(nonControlString(200)).min(1).max(ARTIFACT_LIMITS.maxSheetCols),
    rows: z
      .array(z.array(xlsxCellSchema).max(ARTIFACT_LIMITS.maxSheetCols))
      .max(ARTIFACT_LIMITS.maxSheetRows),
  })
  .strict()
  .refine(
    (s) => s.rows.every((row) => row.length <= s.columns.length),
    "Sheet row has more cells than columns",
  );

export const xlsxSpecSchema = z
  .object({
    format: z.literal("xlsx"),
    title: nonControlString(ARTIFACT_LIMITS.maxTitleChars).optional(),
    author: nonControlString(120).optional(),
    sheets: z.array(xlsxSheetSchema).min(1).max(ARTIFACT_LIMITS.maxSheets),
  })
  .strict();

export const artifactSpecSchema = z.discriminatedUnion("format", [
  pdfSpecSchema,
  docxSpecSchema,
  pptxSpecSchema,
  xlsxSpecSchema,
]);
export type ArtifactSpec = z.infer<typeof artifactSpecSchema>;
export type ArtifactSpecInput = z.input<typeof artifactSpecSchema>;

export interface GeneratedArtifact {
  format: ArtifactFormat;
  fileName: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface GenerateOptions {
  fileName?: string;
  maxBytes?: number;
  maxPages?: number;
}

/** Sanitizes a user-supplied filename and forces the canonical extension for `format`. */
export function artifactFileName(
  format: ArtifactFormat,
  preferred: string | undefined,
  fallbackTitle: string,
): string {
  const ext = `.${format}`;
  const raw = (preferred?.trim() || fallbackTitle.trim() || "artifact")
    .replace(/\.\.+/g, "")
    .replace(/[/\\]+/g, "-")
    .replace(/[^\p{L}\p{N}. _-]+/gu, "")
    .replace(/-+/g, "-")
    .replace(/^[-.]+/, "")
    .trim();
  const base = (raw.toLowerCase().endsWith(ext) ? raw.slice(0, -ext.length) : raw)
    .replace(/[-.]+$/, "")
    .trim()
    .slice(0, ARTIFACT_LIMITS.maxFileNameChars - ext.length);
  return `${base || "artifact"}${ext}`;
}

/** Enforces cumulative text and cell budgets before running any writer. */
function checkSpecBudgets(spec: ArtifactSpec): void {
  let totalText = 0;
  const addText = (s: string | undefined) => {
    if (!s) return;
    totalText += s.length;
    if (totalText > ARTIFACT_LIMITS.maxTotalTextChars) {
      throw new HttpError(400, "artifact.too_much_text", "Artifact text exceeds the maximum allowed size", {
        maxChars: ARTIFACT_LIMITS.maxTotalTextChars,
      });
    }
  };

  if (spec.format === "pdf" || spec.format === "docx") {
    addText(spec.title);
    addText(spec.subtitle);
    let totalTableCells = 0;
    for (const block of spec.blocks) {
      if (block.type === "heading" || block.type === "paragraph") {
        addText(block.text);
      } else if (block.type === "bullets") {
        for (const item of block.items) addText(item);
      } else {
        for (let rowIdx = 0; rowIdx < block.rows.length; rowIdx++) {
          const row = block.rows[rowIdx] ?? [];
          if (row.length > block.headers.length) {
            throw new HttpError(
              400,
              "artifact.invalid_spec",
              `Table row ${rowIdx + 1} has ${row.length} cells, exceeding ${block.headers.length} headers`,
            );
          }
        }
        // Count every generated cell (header row + full column width per data row), including empty padded cells.
        totalTableCells += block.headers.length * (1 + block.rows.length);
        if (totalTableCells > ARTIFACT_LIMITS.maxTotalCells) {
          throw new HttpError(400, "artifact.too_many_cells", "Artifact tables exceed maximum cell limit", {
            maxCells: ARTIFACT_LIMITS.maxTotalCells,
          });
        }
        for (const h of block.headers) addText(h);
        for (const row of block.rows) {
          for (const cell of row) addText(cell);
        }
      }
    }
    return;
  }

  if (spec.format === "pptx") {
    addText(spec.title);
    addText(spec.subtitle);
    let totalTableCells = 0;
    for (const slide of spec.slides) {
      addText(slide.title);
      addText(slide.subtitle);
      addText(slide.notes);
      for (const b of slide.bullets ?? []) addText(b);
      if (slide.table) {
        totalTableCells += slide.table.headers.length * (1 + slide.table.rows.length);
        if (totalTableCells > ARTIFACT_LIMITS.maxTotalCells) {
          throw new HttpError(400, "artifact.too_many_cells", "Artifact tables exceed maximum cell limit", {
            maxCells: ARTIFACT_LIMITS.maxTotalCells,
          });
        }
        for (const h of slide.table.headers) addText(h);
        for (const row of slide.table.rows) {
          for (const cell of row) addText(cell);
        }
      }
    }
    return;
  }

  addText(spec.title);
  let totalCells = 0;
  for (const sheet of spec.sheets) {
    addText(sheet.name);
    totalCells += sheet.columns.length * (1 + sheet.rows.length);
    if (totalCells > ARTIFACT_LIMITS.maxTotalCells) {
      throw new HttpError(400, "artifact.too_many_cells", "Workbook exceeds maximum cell limit", {
        maxCells: ARTIFACT_LIMITS.maxTotalCells,
      });
    }
    for (const col of sheet.columns) addText(col);
    for (const row of sheet.rows) {
      for (const cell of row) {
        if (typeof cell === "string") addText(cell);
        else if (cell && typeof cell === "object") addText(cell.formula);
      }
    }
  }
}

// ---------- PDF writer (Unicode Roboto TTF unwrapped from Apache-2.0 roboto-fontface WOFF1) ----------

const moduleRequire = createRequire(fileURLToPath(import.meta.url));

/** Unwraps a WOFF1 container into a standard TrueType (.ttf) buffer so pdf-lib subsetting produces valid FontFile2 streams. */
function woffToTtf(woff: Uint8Array): Uint8Array {
  const view = new DataView(woff.buffer, woff.byteOffset, woff.byteLength);
  if (woff.byteLength < 44 || view.getUint32(0) !== 0x774f4646) {
    throw new Error("Invalid WOFF1 font container");
  }
  const flavor = view.getUint32(4);
  const numTables = view.getUint16(12);
  const tables: { tag: number; origChecksum: number; data: Uint8Array }[] = [];
  let offset = 44;
  for (let i = 0; i < numTables; i++) {
    const tag = view.getUint32(offset);
    const compOffset = view.getUint32(offset + 4);
    const compLength = view.getUint32(offset + 8);
    const origLength = view.getUint32(offset + 12);
    const origChecksum = view.getUint32(offset + 16);
    offset += 20;
    const raw = woff.subarray(compOffset, compOffset + compLength);
    const data = compLength < origLength ? unzlibSync(raw) : raw;
    tables.push({ tag, origChecksum, data });
  }
  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  for (const t of tables) totalSize += (t.data.length + 3) & ~3;
  const out = new Uint8Array(totalSize);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, flavor);
  outView.setUint16(4, numTables);
  const maxPow2 = 1 << Math.floor(Math.log2(Math.max(1, numTables)));
  outView.setUint16(6, maxPow2 * 16);
  outView.setUint16(8, Math.floor(Math.log2(Math.max(1, numTables))));
  outView.setUint16(10, (numTables - maxPow2) * 16);
  let dataPos = headerSize;
  let dirPos = 12;
  for (const t of tables) {
    outView.setUint32(dirPos, t.tag);
    outView.setUint32(dirPos + 4, t.origChecksum);
    outView.setUint32(dirPos + 8, dataPos);
    outView.setUint32(dirPos + 12, t.data.length);
    dirPos += 16;
    out.set(t.data, dataPos);
    dataPos += (t.data.length + 3) & ~3;
  }
  return out;
}

let cachedPdfFonts: { regular: Uint8Array; bold: Uint8Array } | null = null;

function loadPdfFonts(): { regular: Uint8Array; bold: Uint8Array } {
  if (cachedPdfFonts) return cachedPdfFonts;
  const regularPath = moduleRequire.resolve("roboto-fontface/fonts/roboto/Roboto-Regular.woff");
  const boldPath = moduleRequire.resolve("roboto-fontface/fonts/roboto/Roboto-Bold.woff");
  cachedPdfFonts = {
    regular: woffToTtf(readFileSync(regularPath)),
    bold: woffToTtf(readFileSync(boldPath)),
  };
  return cachedPdfFonts;
}

/** Replaces only control characters and codepoints absent from the embedded font so pdf-lib never throws. */
function sanitizeForFont(text: string, charset: ReadonlySet<number>): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  let out = "";
  for (const ch of normalized) {
    if (ch === "\n") {
      out += "\n";
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f) continue;
    out += charset.has(cp) ? ch : "?";
  }
  return out;
}

function wrapText(
  text: string,
  font: PDFFont,
  charset: ReadonlySet<number>,
  size: number,
  maxWidth: number,
): string[] {
  const clean = sanitizeForFont(text, charset);
  const paragraphs = clean.split("\n");
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trimEnd();
    if (!trimmed) {
      lines.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!word) continue;
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current) {
        lines.push(current);
        current = "";
      }
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        current = word;
        continue;
      }
      // Single token wider than line: split by codepoint.
      let chunk = "";
      for (const ch of word) {
        const next = chunk + ch;
        if (chunk && font.widthOfTextAtSize(next, size) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    }
    if (current) lines.push(current);
  }
  return lines.length ? lines : [""];
}

async function generatePdf(spec: z.infer<typeof pdfSpecSchema>, maxPages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(spec.title);
  if (spec.author) doc.setAuthor(spec.author);
  doc.setCreator("Vanr Drive");

  const { regular: regularBytes, bold: boldBytes } = loadPdfFonts();
  const regular = await doc.embedFont(regularBytes, { subset: true });
  const bold = await doc.embedFont(boldBytes, { subset: true });
  const regularSet = new Set(regular.getCharacterSet());
  const boldSet = new Set(bold.getCharacterSet());

  const pageDims: [number, number] = spec.pageSize === "letter" ? [612, 792] : [595.28, 841.89];
  const marginX = 50;
  const marginTop = 54;
  const marginBottom = 52;
  const contentWidth = pageDims[0] - marginX * 2;

  const ink = rgb(0.11, 0.13, 0.16);
  const muted = rgb(0.38, 0.42, 0.48);
  const ruleColor = rgb(0.84, 0.87, 0.9);
  const headerFill = rgb(0.94, 0.96, 0.97);

  const pages: PDFPage[] = [];
  let page: PDFPage = doc.addPage(pageDims);
  pages.push(page);
  let y = pageDims[1] - marginTop;

  const newPage = () => {
    if (pages.length >= maxPages) {
      throw new HttpError(400, "artifact.too_many_pages", `PDF exceeds the maximum of ${maxPages} pages`, {
        maxPages,
      });
    }
    page = doc.addPage(pageDims);
    pages.push(page);
    y = pageDims[1] - marginTop;
  };

  const ensureSpace = (height: number) => {
    if (y - height < marginBottom) newPage();
  };

  const drawWrapped = (
    text: string,
    opts: {
      font: PDFFont;
      charset: ReadonlySet<number>;
      size: number;
      lineHeight: number;
      color?: ReturnType<typeof rgb>;
      indent?: number;
      prefix?: string;
    },
  ) => {
    const indent = opts.indent ?? 0;
    const prefixW = opts.prefix ? opts.font.widthOfTextAtSize(opts.prefix, opts.size) : 0;
    const lines = wrapText(
      text,
      opts.font,
      opts.charset,
      opts.size,
      Math.max(40, contentWidth - indent - prefixW),
    );
    for (let i = 0; i < lines.length; i++) {
      ensureSpace(opts.lineHeight);
      const line = lines[i] ?? "";
      const color = opts.color ?? ink;
      if (i === 0 && opts.prefix) {
        page.drawText(opts.prefix, {
          x: marginX + indent,
          y: y - opts.size,
          size: opts.size,
          font: opts.font,
          color,
        });
      }
      if (line) {
        page.drawText(line, {
          x: marginX + indent + prefixW,
          y: y - opts.size,
          size: opts.size,
          font: opts.font,
          color,
        });
      }
      y -= opts.lineHeight;
    }
  };

  const atTopOfPage = () => y >= pageDims[1] - marginTop - 1;

  drawWrapped(spec.title, { font: bold, charset: boldSet, size: 20, lineHeight: 26 });
  if (spec.subtitle) {
    y -= 2;
    drawWrapped(spec.subtitle, {
      font: regular,
      charset: regularSet,
      size: 11,
      lineHeight: 16,
      color: muted,
    });
  }
  y -= 6;
  page.drawLine({
    start: { x: marginX, y },
    end: { x: marginX + contentWidth, y },
    thickness: 0.75,
    color: ruleColor,
  });
  y -= 14;

  const measureTableRow = (cells: string[], colCount: number, isHeader: boolean) => {
    const colWidth = contentWidth / colCount;
    const fontSize = isHeader ? 9.5 : 9;
    const cellFont = isHeader ? bold : regular;
    const cellSet = isHeader ? boldSet : regularSet;
    const wrappedCols = Array.from({ length: colCount }, (_, c) =>
      wrapText(cells[c] ?? "", cellFont, cellSet, fontSize, Math.max(20, colWidth - 10)),
    );
    const maxLines = Math.max(1, ...wrappedCols.map((l) => l.length));
    return { colWidth, fontSize, cellFont, wrappedCols, rowHeight: maxLines * 13 + 8, isHeader };
  };

  const renderTableRow = (row: ReturnType<typeof measureTableRow>, colCount: number) => {
    if (y - row.rowHeight < marginBottom && !atTopOfPage()) newPage();
    if (row.isHeader) {
      page.drawRectangle({
        x: marginX,
        y: y - row.rowHeight,
        width: contentWidth,
        height: row.rowHeight,
        color: headerFill,
      });
    }
    page.drawRectangle({
      x: marginX,
      y: y - row.rowHeight,
      width: contentWidth,
      height: row.rowHeight,
      borderColor: ruleColor,
      borderWidth: 0.5,
    });
    for (let c = 0; c < colCount; c++) {
      const cellX = marginX + c * row.colWidth;
      if (c > 0) {
        page.drawLine({
          start: { x: cellX, y },
          end: { x: cellX, y: y - row.rowHeight },
          thickness: 0.5,
          color: ruleColor,
        });
      }
      const lines = row.wrappedCols[c] ?? [];
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        if (!line) continue;
        page.drawText(line, {
          x: cellX + 5,
          y: y - 4 - row.fontSize - li * 13,
          size: row.fontSize,
          font: row.cellFont,
          color: ink,
        });
      }
    }
    y -= row.rowHeight;
  };

  for (const block of spec.blocks) {
    if (block.type === "heading") {
      const size = block.level === 1 ? 16 : block.level === 2 ? 13.5 : 11.5;
      y -= 6;
      ensureSpace(size + 18);
      drawWrapped(block.text, { font: bold, charset: boldSet, size, lineHeight: size + 6 });
      y -= 4;
    } else if (block.type === "paragraph") {
      drawWrapped(block.text, { font: regular, charset: regularSet, size: 10.5, lineHeight: 15 });
      y -= 8;
    } else if (block.type === "bullets") {
      for (const item of block.items) {
        drawWrapped(item, {
          font: regular,
          charset: regularSet,
          size: 10.5,
          lineHeight: 15,
          indent: 8,
          prefix: "• ",
        });
        y -= 2;
      }
      y -= 6;
    } else {
      const usableHeight = pageDims[1] - marginTop - marginBottom;
      const colCount = Math.max(1, block.headers.length);
      const header = measureTableRow(block.headers, colCount, true);
      if (header.rowHeight > usableHeight) {
        throw new HttpError(
          400,
          "artifact.row_too_tall",
          "Table header row exceeds the usable height of a single PDF page",
        );
      }
      y -= 2;
      renderTableRow(header, colCount);
      for (let rowIdx = 0; rowIdx < block.rows.length; rowIdx++) {
        const row = block.rows[rowIdx] ?? [];
        const measured = measureTableRow(row, colCount, false);
        if (measured.rowHeight > usableHeight) {
          throw new HttpError(
            400,
            "artifact.row_too_tall",
            `Table row ${rowIdx + 1} exceeds the usable height of a single PDF page`,
            { row: rowIdx + 1 },
          );
        }
        if (y - measured.rowHeight < marginBottom && !atTopOfPage()) {
          newPage();
          renderTableRow(header, colCount);
        }
        if (y - measured.rowHeight < marginBottom) {
          throw new HttpError(
            400,
            "artifact.row_too_tall",
            `Table row ${rowIdx + 1} with repeated header exceeds the usable height of a single PDF page`,
            { row: rowIdx + 1 },
          );
        }
        renderTableRow(measured, colCount);
      }
      y -= 10;
    }
  }

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (!p) continue;
    const footer = `${i + 1} / ${pages.length}`;
    p.drawText(footer, {
      x: pageDims[0] - marginX - regular.widthOfTextAtSize(footer, 8.5),
      y: 26,
      size: 8.5,
      font: regular,
      color: muted,
    });
  }

  return new Uint8Array(await doc.save());
}

// ---------- DOCX writer ----------

async function generateDocx(spec: z.infer<typeof docxSpecSchema>): Promise<Uint8Array> {
  const children: (Paragraph | Table)[] = [
    new Paragraph({
      text: spec.title,
      heading: HeadingLevel.TITLE,
      spacing: { after: spec.subtitle ? 100 : 220 },
    }),
  ];

  if (spec.subtitle) {
    children.push(
      new Paragraph({
        children: [new TextRun({ text: spec.subtitle, color: "5B6573", size: 22 })],
        spacing: { after: 240 },
      }),
    );
  }

  for (const block of spec.blocks) {
    switch (block.type) {
      case "heading": {
        const level =
          block.level === 1
            ? HeadingLevel.HEADING_1
            : block.level === 2
              ? HeadingLevel.HEADING_2
              : HeadingLevel.HEADING_3;
        children.push(
          new Paragraph({ text: block.text, heading: level, spacing: { before: 200, after: 100 } }),
        );
        break;
      }
      case "paragraph": {
        for (const line of block.text.replace(/\r\n?/g, "\n").split("\n")) {
          children.push(new Paragraph({ children: [new TextRun(line)], spacing: { after: 120 } }));
        }
        break;
      }
      case "bullets": {
        for (const item of block.items) {
          children.push(new Paragraph({ text: item, bullet: { level: 0 }, spacing: { after: 60 } }));
        }
        break;
      }
      case "table": {
        const colCount = Math.max(1, block.headers.length);
        const headerRow = new TableRow({
          tableHeader: true,
          children: block.headers.map(
            (header) =>
              new TableCell({
                shading: { type: ShadingType.CLEAR, fill: "EEF2F5", color: "auto" },
                children: [new Paragraph({ children: [new TextRun({ text: header, bold: true })] })],
              }),
          ),
        });
        const dataRows = block.rows.map(
          (row) =>
            new TableRow({
              children: Array.from({ length: colCount }, (_, c) => {
                const value = row[c] ?? "";
                return new TableCell({
                  children: [new Paragraph({ children: [new TextRun(value)] })],
                });
              }),
            }),
        );
        const edge = { style: BorderStyle.SINGLE, size: 1, color: "D5DCE2" } as const;
        const inner = { style: BorderStyle.SINGLE, size: 1, color: "E4E9EE" } as const;
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: {
              top: edge,
              bottom: edge,
              left: edge,
              right: edge,
              insideHorizontal: inner,
              insideVertical: inner,
            },
            rows: [headerRow, ...dataRows],
          }),
        );
        children.push(new Paragraph({ text: "", spacing: { after: 120 } }));
        break;
      }
    }
  }

  const doc = new Document({
    title: spec.title,
    creator: spec.author ?? "Vanr Drive",
    sections: [{ children }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

// ---------- PPTX writer ----------

const PPTX_SLIDE_BOTTOM_IN = 7.1;
const PPTX_CONT_TABLE_Y_IN = 1.3;
const PPTX_TABLE_WIDTH_IN = 12.1;

function estimatePptxRowHeightIn(cells: readonly string[], colCount: number, isHeader: boolean): number {
  const colWidthIn = PPTX_TABLE_WIDTH_IN / Math.max(1, colCount);
  const charsPerLine = Math.max(8, Math.floor(colWidthIn * (isHeader ? 10 : 11)));
  let maxLines = 1;
  for (let c = 0; c < colCount; c++) {
    const text = cells[c] ?? "";
    const lines = text
      .split(/\r?\n/)
      .reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / charsPerLine)), 0);
    if (lines > maxLines) maxLines = lines;
  }
  return 0.16 + maxLines * (isHeader ? 0.24 : 0.22);
}

/** Splits a PPTX slide table across the current slide and continuation slides so rows never clip off-slide. */
function paginatePptxTable(
  table: NonNullable<z.infer<typeof pptxSlideSchema>["table"]>,
  firstTableY: number,
): { firstSlideRows: string[][]; continuationChunks: string[][][] } {
  const contUsableH = PPTX_SLIDE_BOTTOM_IN - PPTX_CONT_TABLE_Y_IN;
  const colCount = Math.max(1, table.headers.length);
  const headerH = estimatePptxRowHeightIn(table.headers, colCount, true);
  if (headerH > contUsableH) {
    throw new HttpError(
      400,
      "artifact.row_too_tall",
      "Table header row exceeds the usable height of a single PPTX slide",
    );
  }
  const firstBudget = PPTX_SLIDE_BOTTOM_IN - firstTableY - headerH;
  const contBudget = contUsableH - headerH;

  if (table.rows.length === 0) {
    return firstBudget >= 0
      ? { firstSlideRows: [], continuationChunks: [] }
      : { firstSlideRows: [], continuationChunks: [[]] };
  }

  const rowHeights = table.rows.map((row, rowIdx) => {
    const h = estimatePptxRowHeightIn(row, colCount, false);
    if (headerH + h > contUsableH || h > contBudget) {
      throw new HttpError(
        400,
        "artifact.row_too_tall",
        `Table row ${rowIdx + 1} with repeated header exceeds the usable height of a single PPTX slide`,
        { row: rowIdx + 1 },
      );
    }
    return h;
  });

  const firstSlideRows: string[][] = [];
  let idx = 0;
  let used = 0;
  while (idx < table.rows.length) {
    const row = table.rows[idx] as string[];
    const h = rowHeights[idx] as number;
    if (used + h > firstBudget) break;
    firstSlideRows.push(row);
    used += h;
    idx += 1;
  }

  const continuationChunks: string[][][] = [];
  while (idx < table.rows.length) {
    const chunk: string[][] = [];
    let chunkUsed = 0;
    while (idx < table.rows.length) {
      const row = table.rows[idx] as string[];
      const h = rowHeights[idx] as number;
      if (chunkUsed + h > contBudget) break;
      chunk.push(row);
      chunkUsed += h;
      idx += 1;
    }
    continuationChunks.push(chunk);
  }
  return { firstSlideRows, continuationChunks };
}

function buildPptxTableRows(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): PptxGenJS.TableRow[] {
  const colCount = Math.max(1, headers.length);
  return [
    headers.map((header) => ({
      text: header,
      options: { bold: true, fill: { color: "EEF2F5" }, color: "1B222C", fontSize: 12 },
    })),
    ...rows.map((row) =>
      Array.from({ length: colCount }, (_, c) => ({
        text: row[c] ?? "",
        options: { color: "242D38", fontSize: 11 },
      })),
    ),
  ];
}

async function generatePptx(spec: z.infer<typeof pptxSpecSchema>): Promise<Uint8Array> {
  // Pre-compute table pagination across all slides and enforce total resulting slides <= maxSlides before writing.
  const planned = spec.slides.map((slideSpec) => {
    let cursorY = 1.25;
    if (slideSpec.subtitle) cursorY += 0.55;
    const hasBullets = Boolean(slideSpec.bullets?.length);
    const hasTable = Boolean(slideSpec.table);
    const bulletHeight = hasBullets ? Math.max(1.2, hasTable ? 2.1 : 5.4 - cursorY) : 0;
    const tableStartY = hasBullets ? cursorY + bulletHeight + 0.2 : cursorY;
    const tablePages = slideSpec.table ? paginatePptxTable(slideSpec.table, tableStartY) : null;
    return { slideSpec, bulletHeight, tableStartY, tablePages };
  });

  const totalResultingSlides =
    1 + planned.reduce((sum, item) => sum + 1 + (item.tablePages?.continuationChunks.length ?? 0), 0);
  if (totalResultingSlides > ARTIFACT_LIMITS.maxSlides) {
    throw new HttpError(
      400,
      "artifact.too_many_slides",
      `Presentation expands to ${totalResultingSlides} slides, exceeding the maximum of ${ARTIFACT_LIMITS.maxSlides}`,
      { maxSlides: ARTIFACT_LIMITS.maxSlides, slides: totalResultingSlides },
    );
  }

  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.title = spec.title;
  pptx.author = spec.author ?? "Vanr Drive";

  // Cover slide
  const cover = pptx.addSlide();
  cover.background = { color: "F7F8FA" };
  cover.addText(spec.title, {
    x: 0.8,
    y: 2.2,
    w: 11.7,
    h: 1.4,
    fontSize: 34,
    bold: true,
    color: "1B222C",
    fontFace: "Calibri",
  });
  if (spec.subtitle) {
    cover.addText(spec.subtitle, {
      x: 0.8,
      y: 3.7,
      w: 11.7,
      h: 0.9,
      fontSize: 18,
      color: "5B6573",
      fontFace: "Calibri",
    });
  }

  const addSlideTitle = (target: PptxGenJS.Slide, titleText: string) => {
    target.background = { color: "FFFFFF" };
    target.addText(titleText, {
      x: 0.6,
      y: 0.45,
      w: PPTX_TABLE_WIDTH_IN,
      h: 0.75,
      fontSize: 24,
      bold: true,
      color: "1B222C",
      fontFace: "Calibri",
    });
  };

  for (const { slideSpec, bulletHeight, tableStartY, tablePages } of planned) {
    const slide = pptx.addSlide();
    addSlideTitle(slide, slideSpec.title);

    let cursorY = 1.25;
    if (slideSpec.subtitle) {
      slide.addText(slideSpec.subtitle, {
        x: 0.6,
        y: cursorY,
        w: PPTX_TABLE_WIDTH_IN,
        h: 0.45,
        fontSize: 14,
        color: "5B6573",
        fontFace: "Calibri",
      });
      cursorY += 0.55;
    }

    if (slideSpec.bullets?.length) {
      slide.addText(
        slideSpec.bullets.map((text) => ({
          text,
          options: { bullet: true, breakLine: true, fontSize: 16, color: "242D38" },
        })),
        {
          x: 0.65,
          y: cursorY,
          w: 12.0,
          h: bulletHeight,
          valign: "top",
          fontFace: "Calibri",
          paraSpaceAfter: 8,
        },
      );
    }

    if (slideSpec.table && tablePages) {
      if (tablePages.firstSlideRows.length > 0 || tablePages.continuationChunks.length === 0) {
        slide.addTable(buildPptxTableRows(slideSpec.table.headers, tablePages.firstSlideRows), {
          x: 0.6,
          y: tableStartY,
          w: PPTX_TABLE_WIDTH_IN,
          border: { type: "solid", pt: 0.5, color: "D5DCE2" },
          fontFace: "Calibri",
        });
      }
      for (const chunk of tablePages.continuationChunks) {
        const cont = pptx.addSlide();
        addSlideTitle(cont, `${slideSpec.title} (cont.)`);
        cont.addTable(buildPptxTableRows(slideSpec.table.headers, chunk), {
          x: 0.6,
          y: PPTX_CONT_TABLE_Y_IN,
          w: PPTX_TABLE_WIDTH_IN,
          border: { type: "solid", pt: 0.5, color: "D5DCE2" },
          fontFace: "Calibri",
        });
      }
    }

    if (slideSpec.notes) {
      slide.addNotes(slideSpec.notes);
    }
  }

  const out = await pptx.write({ outputType: "uint8array" });
  return out instanceof Uint8Array ? out : new Uint8Array(out as ArrayBuffer);
}

// ---------- XLSX writer (formula-injection safe on plain strings) ----------

/** Truncates `value` to at most `maxCodeUnits` UTF-16 code units without splitting surrogate pairs. */
function truncateUtf16Safe(value: string, maxCodeUnits: number): string {
  if (value.length <= maxCodeUnits) return value;
  let out = "";
  for (const cp of value) {
    if (out.length + cp.length > maxCodeUnits) break;
    out += cp;
  }
  return out;
}

/** Sanitizes and deduplicates Excel worksheet names (max 31 UTF-16 code units, no surrogate split, no []:*?/\, no edge apostrophes, not reserved "History"). */
function uniqueSheetName(raw: string, used: Set<string>, index: number): string {
  const trimmed = raw.replace(/[[\]:*?/\\]/g, " ").replace(/^[\s']+|[\s']+$/g, "");
  const cleaned = truncateUtf16Safe(trimmed, 31).replace(/^[\s']+|[\s']+$/g, "");
  const base = !cleaned ? `Sheet ${index + 1}` : /^history$/i.test(cleaned) ? `${cleaned} (1)` : cleaned;
  let candidate = base;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) {
    const suffix = ` ${n}`;
    const stem = truncateUtf16Safe(base, 31 - suffix.length).replace(/^[\s']+|[\s']+$/g, "");
    candidate = `${stem || "Sheet"}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Neutralizes plain string cells that Excel/Sheets could interpret as active formulas (OWASP CSV/Excel
 * injection). Explicit formula cells use `{ formula: string }` objects and stay separate from plain strings.
 */
export function safeExcelText(text: string): string {
  return protectCell(text);
}

async function generateXlsx(spec: z.infer<typeof xlsxSpecSchema>): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  wb.creator = spec.author ?? "Vanr Drive";
  if (spec.title) wb.title = spec.title;

  const usedNames = new Set<string>();
  spec.sheets.forEach((sheetSpec, idx) => {
    const ws = wb.addWorksheet(uniqueSheetName(sheetSpec.name, usedNames, idx));
    const headerRow = ws.addRow(sheetSpec.columns.map((col) => safeExcelText(col)));
    headerRow.font = { bold: true };

    for (const row of sheetSpec.rows) {
      const values = sheetSpec.columns.map((_, c) => {
        const cell = row[c];
        if (cell === undefined || cell === null) return "";
        if (typeof cell === "string") return safeExcelText(cell);
        if (typeof cell === "number" || typeof cell === "boolean") return cell;
        const expr = cell.formula.trim().replace(/^=+/, "");
        return { formula: expr };
      });
      ws.addRow(values);
    }

    // Readable default column widths bounded to avoid huge layouts.
    sheetSpec.columns.forEach((col, c) => {
      let width = Math.min(48, Math.max(12, col.length + 3));
      for (const row of sheetSpec.rows.slice(0, 100)) {
        const cell = row[c];
        const len =
          typeof cell === "string"
            ? cell.length
            : typeof cell === "number" || typeof cell === "boolean"
              ? String(cell).length
              : 14;
        if (len + 2 > width) width = Math.min(48, len + 2);
      }
      ws.getColumn(c + 1).width = width;
    });
  });

  const buffer = await wb.xlsx.writeBuffer();
  return new Uint8Array(buffer instanceof ArrayBuffer ? buffer : (buffer as Uint8Array));
}

// ---------- Public generator + Drive storage path ----------

/** Generates a validated binary artifact (PDF, DOCX, PPTX, or XLSX) from a declarative spec. */
export async function generateArtifact(
  rawSpec: ArtifactSpecInput,
  options: GenerateOptions = {},
): Promise<GeneratedArtifact> {
  const parsed = artifactSpecSchema.safeParse(rawSpec);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "artifact.invalid_spec", `${where}${issue?.message ?? "Invalid artifact spec"}`);
  }
  const spec = parsed.data;
  checkSpecBudgets(spec);

  const maxBytes = Math.min(options.maxBytes ?? ARTIFACT_LIMITS.maxBytes, MAX_UPLOAD_BYTES);
  const maxPages = Math.min(options.maxPages ?? ARTIFACT_LIMITS.maxPages, ARTIFACT_LIMITS.maxPages);
  const title = spec.title ?? (spec.format === "xlsx" ? (spec.sheets[0]?.name ?? "Workbook") : "Artifact");
  const fileName = artifactFileName(spec.format, options.fileName, title);
  const contentType = ARTIFACT_MIME[spec.format];

  let bytes: Uint8Array;
  switch (spec.format) {
    case "pdf":
      bytes = await generatePdf(spec, maxPages);
      break;
    case "docx":
      bytes = await generateDocx(spec);
      break;
    case "pptx":
      bytes = await generatePptx(spec);
      break;
    case "xlsx":
      bytes = await generateXlsx(spec);
      break;
  }

  if (bytes.byteLength === 0) {
    throw new HttpError(500, "artifact.empty", "Generated artifact is empty");
  }
  if (bytes.byteLength > maxBytes) {
    throw new HttpError(413, "file.too_large", "Generated file exceeds the upload size limit", {
      maxBytes,
    });
  }

  // Verify the generated bytes pass Drive's magic-byte sniffer with the expected MIME type.
  const detected = sniffType(bytes.subarray(0, SNIFF_BYTES), fileName);
  if (detected !== contentType) {
    throw new HttpError(500, "artifact.type_mismatch", `Generated bytes did not match ${spec.format}`);
  }

  return { format: spec.format, fileName, contentType, bytes };
}

export interface StoreArtifactInput {
  workspaceId: string;
  title: string;
  fileName?: string;
  author: ActorRef;
  spec: ArtifactSpecInput;
  channelId?: string | null;
  threadId?: string | null;
  note?: string | null;
  /** When set, saves a new version on this existing binary Drive file instead of creating a new file. */
  existing?: { row: FileRow; parentVersion: number };
  maxBytes?: number;
}

/** Generates a binary artifact and saves it through Vanr Drive's upload validation, blob store, and versioning. */
export async function generateAndStoreArtifact(
  deps: AppDeps,
  input: StoreArtifactInput,
): Promise<{ artifact: GeneratedArtifact; row: FileRow; version: FileVersionRow }> {
  const parsedTitle = titleSchema.safeParse(input.title);
  if (!parsedTitle.success) {
    throw new HttpError(400, "file_name_required", "The file needs a valid title");
  }
  const trimmedTitle = parsedTitle.data;
  const artifact = await generateArtifact(input.spec, {
    fileName: input.fileName ?? trimmedTitle,
    maxBytes: input.maxBytes,
  });

  // Route bytes through Drive's real multipart upload validator (drive.ts:readFormFile) so filename,
  // MAX_UPLOAD_BYTES, and payload normalization match human uploads identically.
  const form = new FormData();
  const copy = new Uint8Array(artifact.bytes.byteLength);
  copy.set(artifact.bytes);
  form.set("file", new File([copy], artifact.fileName, { type: artifact.contentType }));
  const file = await readFormFile(form as unknown as Form);

  if (input.existing) {
    const saved = await addVersion(deps, {
      row: input.existing.row,
      author: input.author,
      parentVersion: input.existing.parentVersion,
      title: trimmedTitle,
      note: input.note ?? null,
      file,
    });
    return { artifact, ...saved };
  }

  const created = await createFile(deps, {
    workspaceId: input.workspaceId,
    title: trimmedTitle,
    author: input.author,
    channelId: input.channelId ?? null,
    threadId: input.threadId ?? null,
    note: input.note ?? null,
    file,
  });
  return { artifact, ...created };
}
