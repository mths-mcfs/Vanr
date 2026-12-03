// Xberg in a short-lived process: the zip comes in on stdin and the pages go out on stdout. It is native code, so
// ending the extraction Worker doesn't stop it, and a 2 KB document that cites the same chapter, slide or link
// thousands of times grows past its own limits. Here the memory and the deadline are ours, and reaching either one
// ends this process, never the server.
import { type ExtractInput, type ExtractionConfig, extract } from "@xberg-io/xberg";
import { capped, EXTRACT_TIMEOUT_MS, type ExtractLimits, type Page } from "./drive-extract-core";

const MAX_RSS = 1024 * 1024 * 1024;

setTimeout(() => process.exit(1), EXTRACT_TIMEOUT_MS);
setInterval(() => {
  if (process.memoryUsage.rss() > MAX_RSS) process.exit(1);
}, 20);

const [type, limitsJson] = process.argv.slice(2) as [string, string];
const limits = JSON.parse(limitsJson) as ExtractLimits;

const config: ExtractionConfig = {
  // Xberg caches what it reads as plain text under the home directory.
  useCache: false,
  disableOcr: true,
  outputFormat: "markdown" as ExtractionConfig["outputFormat"],
  escapeMarkdown: false,
  pages: { extractPages: true },
  securityLimits: {
    maxArchiveSize: limits.zipBytes,
    maxFilesInArchive: limits.entries,
    maxContentSize: limits.zipBytes,
    maxTableCells: 500_000,
  },
};

/** Up to this many columns, a sheet keeps the header and the separator of its whole width. */
const WIDE_SHEET = 50;

/**
 * Xberg fills the sheet's whole rectangle: two distant cells are thousands of empty ones. The empty rows go away, and
 * so do the empty cells after the last value of a row. The other cells keep their column, with a long run of empty
 * ones before them written as bare bars.
 */
function withoutEmptyCells(sheet: string): string {
  const lines = sheet.split("\n");
  const top = lines.findIndex((line) => line.startsWith("|"));
  if (top < 0) return sheet;
  // An empty cell is two spaces between bars; `\|` is a bar of the text.
  const trimmed = (row: string) => {
    let end = row.length;
    while (row.endsWith("|  |", end) && row[end - 5] !== "\\") end -= 3;
    return row.slice(0, end);
  };
  const short = (row: string) => row.replace(/(?: {2}\|){10,}/g, (run) => "|".repeat(run.length / 3));
  const [header = "", separator = "", ...rows] = lines.slice(top);
  const width = separator.split("|").length - 2;
  const named = width - (header.length - trimmed(header).length) / 3;
  return [
    ...lines.slice(0, top),
    ...(width > WIDE_SHEET ? [short(trimmed(header)), `|${"-|".repeat(named)}`] : [header, separator]),
    ...rows
      .map(trimmed)
      .filter((row) => row !== "|")
      .map(short),
  ].join("\n");
}

async function read(): Promise<Page[]> {
  const input = { kind: "bytes", bytes: await Bun.stdin.bytes(), mimeType: type } as ExtractInput;
  const { results, errors } = await extract(input, config);
  const doc = results?.[0];
  if (!doc) throw new Error(errors?.[0]?.message ?? "nothing was read");
  // Formats without pages of their own (OpenDocument text, EPUB) only have the whole text.
  const pages = doc.pages?.length
    ? doc.pages.map((p) => ({
        page: p.pageNumber,
        markdown: (p.sheetName === undefined ? p.content : withoutEmptyCells(p.content)).trim(),
      }))
    : [{ page: 1, markdown: doc.content?.trim() ?? "" }];
  return capped(
    pages.filter((p) => p.markdown),
    limits.textChars,
  );
}

const result = await read().then(
  (pages) => ({ pages }),
  (err) => ({ error: err instanceof Error ? err.message : String(err) }),
);
await Bun.write(Bun.stdout, JSON.stringify(result));
process.exit(0);
