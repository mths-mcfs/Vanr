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

/**
 * Xberg fills the sheet's whole rectangle: two distant cells are thousands of empty ones. Under the table's header,
 * the empty rows go away and so do the empty cells after the last value of a row; the other cells keep their column.
 */
function withoutEmptyCells(sheet: string): string {
  let inBody = false;
  const lines: string[] = [];
  for (const line of sheet.split("\n")) {
    let end = line.length;
    // An empty cell is two spaces between bars; `\|` is a bar of the text.
    if (inBody) while (line.endsWith("|  |", end) && line[end - 5] !== "\\") end -= 3;
    if (line.startsWith("| ---")) inBody = true;
    if (!inBody || line.slice(0, end) !== "|") lines.push(line.slice(0, end));
  }
  return lines.join("\n");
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
