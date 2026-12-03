// Test files made on the spot (a PDF with text per page, docx, pptx, xlsx, odt, epub, PNG), with no binary kept
// in the repository.
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";

/** A minimal PDF with one line of text (ASCII) per page and a correct xref. */
export function makePdf(pages: string[]): Uint8Array {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  const font = 3 + pages.length * 2;
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  for (const [i, text] of pages.entries()) {
    const stream = `BT /F1 18 Tf 72 700 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
    );
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, body] of objs.entries()) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

export function makeZip(files: Record<string, string | Uint8Array>): Uint8Array {
  return zipSync(
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])),
  );
}

const OFFICE_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relationships = (...rels: [id: string, type: string, target: string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.map(([id, type, target]) => `<Relationship Id="${id}" Type="${OFFICE_RELS}/${type}" Target="${target}"/>`).join("")}</Relationships>`;

const para = (text: string, style?: string) =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;

export function makeDocx(paragraphs: { text: string; style?: string }[]): Uint8Array {
  return makeZip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": `<?xml version="1.0"?><w:document><w:body>${paragraphs.map((p) => para(p.text, p.style)).join("")}</w:body></w:document>`,
  });
}

/** `order` gives the slide file (1-based) at each position of the presentation. */
export function makePptx(slides: string[][], order = slides.map((_, i) => i + 1)): Uint8Array {
  const files: Record<string, string> = {
    "[Content_Types].xml": "<Types/>",
    "_rels/.rels": relationships(["rId1", "officeDocument", "ppt/presentation.xml"]),
    "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${OFFICE_RELS}"><p:sldIdLst>${order.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relationships(
      ...order.map((n, i): [string, string, string] => [`rId${i + 1}`, "slide", `slides/slide${n}.xml`]),
    ),
  };
  for (const [i, lines] of slides.entries())
    files[`ppt/slides/slide${i + 1}.xml`] =
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  return makeZip(files);
}

const columnName = (x: number): string =>
  (x < 26 ? "" : columnName(Math.floor(x / 26) - 1)) + String.fromCharCode(65 + (x % 26));

/** One sheet per item; the text cells go in sharedStrings, and an empty text is no cell at all. */
export function makeXlsx(sheets: { name: string; rows: (string | number)[][] }[]): Uint8Array {
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const shared: string[] = [];
  const files: Record<string, string> = {
    "[Content_Types].xml": "<Types/>",
    "_rels/.rels": relationships(["rId1", "officeDocument", "xl/workbook.xml"]),
    "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${OFFICE_RELS}"><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships(
      ...sheets.map((_, i): [string, string, string] => [
        `rId${i + 1}`,
        "worksheet",
        `worksheets/sheet${i + 1}.xml`,
      ]),
      [`rId${sheets.length + 1}`, "sharedStrings", "sharedStrings.xml"],
    ),
  };
  for (const [i, s] of sheets.entries()) {
    const rows = s.rows
      .map(
        (r, y) =>
          `<row r="${y + 1}">${r
            .map((cell, x) => {
              if (cell === "") return "";
              const at = `r="${columnName(x)}${y + 1}"`;
              if (typeof cell === "number") return `<c ${at}><v>${cell}</v></c>`;
              shared.push(cell);
              return `<c ${at} t="s"><v>${shared.length - 1}</v></c>`;
            })
            .join("")}</row>`,
      )
      .join("");
    files[`xl/worksheets/sheet${i + 1}.xml`] =
      `<worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`;
  }
  files["xl/sharedStrings.xml"] =
    `<sst xmlns="${main}">${shared.map((t) => `<si><t>${t}</t></si>`).join("")}</sst>`;
  return makeZip(files);
}

/** An OpenDocument text: a heading and its paragraphs. */
export function makeOdt(heading: string, paragraphs: string[]): Uint8Array {
  return makeZip({
    mimetype: "application/vnd.oasis.opendocument.text",
    "content.xml": `<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h text:outline-level="1">${heading}</text:h>${paragraphs.map((p) => `<text:p>${p}</text:p>`).join("")}</office:text></office:body></office:document-content>`,
  });
}

/** An EPUB with one file per chapter; `spine` gives the chapter (0-based) at each position of the reading order. */
export function makeEpub(chapters: string[], spine = chapters.map((_, i) => i)): Uint8Array {
  return makeZip({
    mimetype: "application/epub+zip",
    "META-INF/container.xml": `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    "book.opf": `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest>${chapters.map((_, i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${spine.map((i) => `<itemref idref="c${i}"/>`).join("")}</spine></package>`,
    ...Object.fromEntries(
      chapters.map((text, i) => [
        `c${i}.xhtml`,
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter ${i + 1}</h1><p>${text}</p></body></html>`,
      ]),
    ),
  });
}

export async function makePng(width = 800, height = 600): Promise<Uint8Array> {
  const buf = await sharp({ create: { width, height, channels: 3, background: "#3366ff" } })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}
