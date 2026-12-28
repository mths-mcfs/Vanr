// Isolated Xberg subprocess so hostile zip-expansion bombs can be killed for memory/deadline without hitting the server.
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

const WIDE_SHEET = 50;

/** Strips empty Excel rows/trailing empty columns while preserving column positions. */
function withoutEmptyCells(sheet: string): string {
  const lines = sheet.split("\n");
  const top = lines.findIndex((line) => line.startsWith("|"));
  if (top < 0) return sheet;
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
