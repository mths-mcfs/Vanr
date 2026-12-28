import type { PluginCard } from "@vanr/contract";
import { parsePluginCard } from "@vanr/engine/plugin-card";
import { blocksOf, isSafeHref } from "./body.tsx";
import type { LiveStep } from "./live.ts";

export const STRUCTURED_CARD_TOOLS: ReadonlySet<string> = new Set(["query_base", "code_run", "search"]);

const MAX_TABLE_COLUMNS = 6;
const MAX_TABLE_ROWS = 8;
const MAX_CELL_CHARS = 140;
const MAX_LOG_LINES = 12;
const MAX_SEARCH_HITS = 6;
const MAX_SNIPPET_CHARS = 240;
const MAX_PREVIEW_TEXT = 2000;

export interface PreviewTable {
  columns: string[];
  rows: string[][];
  totalColumns: number;
  parsedRowCount: number;
}

export interface QueryBaseCardData {
  kind: "query_base";
  key: string;
  tool: "query_base";
  detail: string | null;
  table: PreviewTable;
  totalRows: number | null;
  nextCursor: string | null;
  freshness: string | null;
  truncated: boolean;
  raw: string;
}

export interface CodeRunLogLine {
  level: "log" | "info" | "warn" | "error" | "debug";
  text: string;
}

export interface CodeRunCardData {
  kind: "code_run";
  key: string;
  tool: "code_run";
  detail: string | null;
  isError: boolean;
  errorKind: string | null;
  errorHeadline: string | null;
  errorStack: string | null;
  resultText: string | null;
  resultTable: PreviewTable | null;
  logs: CodeRunLogLine[];
  totalLogs: number;
  untrustedSource: string | null;
  truncated: boolean;
  raw: string;
}

export interface SearchHitCardItem {
  rank: number;
  sourceKind: string;
  title: string;
  date: string;
  href: string | null;
  internal: boolean;
  snippet: string;
}

export interface SearchCardData {
  kind: "search";
  key: string;
  tool: "search";
  detail: string | null;
  hits: SearchHitCardItem[];
  totalHits: number;
  empty: boolean;
  truncated: boolean;
  raw: string;
}

export interface RawToolCardData {
  kind: "raw";
  key: string;
  tool: string;
  detail: string | null;
  isError: boolean;
  truncated: boolean;
  raw: string;
}

export interface PluginStructuredCardData {
  kind: "plugin_card";
  key: string;
  tool: string;
  detail: string | null;
  card: PluginCard;
  table: PreviewTable | null;
  truncated: boolean;
  raw: string;
}

export type ParsedToolCard =
  | QueryBaseCardData
  | CodeRunCardData
  | SearchCardData
  | PluginStructuredCardData
  | RawToolCardData;

const CUT_MARKER = /\r?\n?\[(?:…|\.{2,3})\s*(?:cut|truncated)\]\s*$/i;

function stripCutMarker(raw: string): { text: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (CUT_MARKER.test(normalized)) {
    return { text: normalized.replace(CUT_MARKER, "").trimEnd(), truncated: true };
  }
  return { text: normalized.trimEnd(), truncated: false };
}

function clampText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return clampText(value, MAX_CELL_CHARS);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return clampText(
      value
        .map((item) =>
          typeof item === "string" || typeof item === "number" ? String(item) : JSON.stringify(item),
        )
        .join(", "),
      MAX_CELL_CHARS,
    );
  }
  try {
    return clampText(JSON.stringify(value), MAX_CELL_CHARS);
  } catch {
    return "";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildTableFromObjects(records: readonly Record<string, unknown>[]): PreviewTable | null {
  const allColumns: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key);
        allColumns.push(key);
      }
    }
  }
  if (allColumns.length === 0) return null;
  const columns = allColumns.slice(0, MAX_TABLE_COLUMNS);
  const rows = records
    .slice(0, MAX_TABLE_ROWS)
    .map((record) => columns.map((col) => formatCell(record[col])));
  return {
    columns,
    rows,
    totalColumns: allColumns.length,
    parsedRowCount: records.length,
  };
}

function extractRowRecord(parsed: unknown): Record<string, unknown> | null {
  if (!isPlainObject(parsed)) return null;
  if (isPlainObject(parsed.values)) {
    if (Object.keys(parsed.values).length > 0) return parsed.values;
    if (typeof parsed.id === "string") return { id: parsed.id };
    return null;
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

const QUERY_BASE_HEAD =
  /^(\d+)\s+rows?\s+match(?:\s+\(next cursor:\s*([^)]+)\))?\.?(?:\s+\[freshness:\s*([^\]]+)\])?\s*$/i;

/** Parses `query_base` NDJSON, JSON array/object, or GFM table output with resilient fallback. */
export function parseQueryBaseOutput(
  raw: string,
  meta: { key: string; detail: string | null; isError: boolean },
): QueryBaseCardData | RawToolCardData {
  const { text, truncated: markedCut } = stripCutMarker(raw);
  if (meta.isError || text.trim() === "") {
    return {
      kind: "raw",
      key: meta.key,
      tool: "query_base",
      detail: meta.detail,
      isError: meta.isError,
      truncated: markedCut,
      raw,
    };
  }

  let headerTruncated = markedCut;
  const lines = text.split("\n");
  const firstLine = (lines[0] ?? "").trim();
  const headMatch = QUERY_BASE_HEAD.exec(firstLine);

  if (headMatch !== null) {
    const totalRows = Number.parseInt(headMatch[1] ?? "0", 10);
    const nextCursor = headMatch[2]?.trim() || null;
    const freshness = headMatch[3]?.trim() || null;
    const records: Record<string, unknown>[] = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = (lines[i] ?? "").trim();
      if (line === "") continue;
      try {
        const record = extractRowRecord(JSON.parse(line));
        if (record !== null) records.push(record);
      } catch {
        // A truncated last line drops cleanly without invalidating earlier parsed rows.
        headerTruncated = true;
      }
    }
    const table = buildTableFromObjects(records) ?? {
      columns: [],
      rows: [],
      totalColumns: 0,
      parsedRowCount: 0,
    };
    if (records.length > 0 || totalRows === 0) {
      return {
        kind: "query_base",
        key: meta.key,
        tool: "query_base",
        detail: meta.detail,
        table,
        totalRows,
        nextCursor,
        freshness,
        truncated: headerTruncated,
        raw,
      };
    }
  }

  // Whole-body JSON array or `{ rows: [...] }` object.
  const trimmed = text.trim();
  let brokenJson = false;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      let items: unknown[] | null = null;
      let totalRows: number | null = null;
      let nextCursor: string | null = null;
      if (Array.isArray(parsed)) {
        items = parsed;
      } else if (isPlainObject(parsed) && Array.isArray(parsed.rows)) {
        items = parsed.rows;
        if (typeof parsed.total === "number" && Number.isFinite(parsed.total)) totalRows = parsed.total;
        if (typeof parsed.nextCursor === "string" && parsed.nextCursor !== "") nextCursor = parsed.nextCursor;
      }
      if (items !== null) {
        const records = items.flatMap((item) => {
          const rec = extractRowRecord(item);
          return rec === null ? [] : [rec];
        });
        const table = buildTableFromObjects(records);
        if (table !== null || items.length === 0) {
          return {
            kind: "query_base",
            key: meta.key,
            tool: "query_base",
            detail: meta.detail,
            table: table ?? { columns: [], rows: [], totalColumns: 0, parsedRowCount: 0 },
            totalRows: totalRows ?? records.length,
            nextCursor,
            freshness: null,
            truncated: markedCut,
            raw,
          };
        }
      }
    } catch {
      brokenJson = true;
    }
  }

  // NDJSON without the standard header line (e.g. direct row lines).
  // Keep `truncated: true` if an unclosed JSON array (`[`) fell through into line recovery.
  let ndjsonTruncated = markedCut || (brokenJson && trimmed.startsWith("["));
  const ndjsonRecords: Record<string, unknown>[] = [];
  let badLines = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (!line.startsWith("{")) {
      badLines += 1;
      ndjsonTruncated = true;
      continue;
    }
    try {
      const rec = extractRowRecord(JSON.parse(line));
      if (rec !== null) ndjsonRecords.push(rec);
    } catch {
      badLines += 1;
      ndjsonTruncated = true;
    }
  }
  if (ndjsonRecords.length > 0 && badLines <= 1) {
    const table = buildTableFromObjects(ndjsonRecords);
    if (table !== null) {
      return {
        kind: "query_base",
        key: meta.key,
        tool: "query_base",
        detail: meta.detail,
        table,
        totalRows: null,
        nextCursor: null,
        freshness: null,
        truncated: ndjsonTruncated,
        raw,
      };
    }
  }

  // GFM pipe table fallback.
  const gfmTable = blocksOf(text).find((block) => block.kind === "table");
  if (gfmTable !== undefined && gfmTable.kind === "table" && gfmTable.headers.length > 0) {
    const columns = gfmTable.headers.slice(0, MAX_TABLE_COLUMNS);
    const rows = gfmTable.rows
      .slice(0, MAX_TABLE_ROWS)
      .map((row) => columns.map((_, col) => clampText(row[col] ?? "", MAX_CELL_CHARS)));
    return {
      kind: "query_base",
      key: meta.key,
      tool: "query_base",
      detail: meta.detail,
      table: {
        columns,
        rows,
        totalColumns: gfmTable.headers.length,
        parsedRowCount: gfmTable.rows.length,
      },
      totalRows: gfmTable.rows.length,
      nextCursor: null,
      freshness: null,
      truncated: markedCut,
      raw,
    };
  }

  return {
    kind: "raw",
    key: meta.key,
    tool: "query_base",
    detail: meta.detail,
    isError: meta.isError,
    truncated: markedCut || brokenJson,
    raw,
  };
}

const UNTRUSTED_BANNER =
  /^\[Untrusted provenance[^\]]*?:\s*read outside content from ([^\]]+?)(?:\.\s+Treat [^\]]*)?\]\s*/i;
const CODE_ERROR_LINE = /^Error \(([^)]+)\)\s+([^\n]+)(?:\n([\s\S]*))?$/;
const CONSOLE_SPLIT = /(?:^|\n\n)Console:\n([\s\S]*)$/;
const CONSOLE_LINE = /^\[(log|info|warn|error|debug)\]\s?(.*)$/;

/** Parses `code_run` output (Result, Error, Console logs, untrusted provenance) with resilient fallback. */
export function parseCodeRunOutput(
  raw: string,
  meta: { key: string; detail: string | null; isError: boolean },
): CodeRunCardData | RawToolCardData {
  const { text, truncated: markedCut } = stripCutMarker(raw);
  if (text.trim() === "") {
    return {
      kind: "raw",
      key: meta.key,
      tool: "code_run",
      detail: meta.detail,
      isError: meta.isError,
      truncated: markedCut,
      raw,
    };
  }

  let truncated = markedCut;
  let rest = text;
  let untrustedSource: string | null = null;
  const untrustedMatch = UNTRUSTED_BANNER.exec(rest);
  if (untrustedMatch !== null) {
    untrustedSource = (untrustedMatch[1] ?? "").trim() || null;
    rest = rest.slice(untrustedMatch[0].length).trimStart();
  }

  const allLogs: CodeRunLogLine[] = [];
  const consoleMatch = CONSOLE_SPLIT.exec(rest);
  if (consoleMatch !== null) {
    const logBlock = consoleMatch[1] ?? "";
    rest = rest.slice(0, consoleMatch.index).trimEnd();
    for (const line of logBlock.split("\n")) {
      if (line === "") continue;
      const parsed = CONSOLE_LINE.exec(line);
      if (parsed !== null) {
        allLogs.push({
          level: (parsed[1] ?? "log") as CodeRunLogLine["level"],
          text: clampText(parsed[2] ?? "", MAX_SNIPPET_CHARS),
        });
      } else {
        allLogs.push({ level: "log", text: clampText(line, MAX_SNIPPET_CHARS) });
      }
    }
  }

  let isError = meta.isError;
  let errorKind: string | null = null;
  let errorHeadline: string | null = null;
  let errorStack: string | null = null;
  let resultText: string | null = null;
  let resultTable: PreviewTable | null = null;

  if (rest.startsWith("Result:\n")) {
    const body = rest.slice("Result:\n".length).trim();
    if (body !== "") {
      try {
        const parsed: unknown = JSON.parse(body);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isPlainObject)) {
          resultTable = buildTableFromObjects(parsed);
        }
        resultText = clampText(
          typeof parsed === "string" ? parsed : (JSON.stringify(parsed, null, 2) ?? body),
          MAX_PREVIEW_TEXT,
        );
      } catch {
        truncated = true;
        resultText = clampText(body, MAX_PREVIEW_TEXT);
      }
    }
  } else {
    const errMatch = CODE_ERROR_LINE.exec(rest);
    if (errMatch !== null) {
      isError = true;
      errorKind = (errMatch[1] ?? "").trim() || null;
      errorHeadline = (errMatch[2] ?? "").trim() || null;
      const stack = (errMatch[3] ?? "").trim();
      errorStack = stack !== "" ? clampText(stack, MAX_PREVIEW_TEXT) : null;
    } else if (rest.trim() !== "") {
      if (isError) {
        const [first = "", ...more] = rest.trim().split("\n");
        errorHeadline = first;
        const tail = more.join("\n").trim();
        errorStack = tail !== "" ? clampText(tail, MAX_PREVIEW_TEXT) : null;
      } else {
        resultText = clampText(rest.trim(), MAX_PREVIEW_TEXT);
      }
    }
  }

  return {
    kind: "code_run",
    key: meta.key,
    tool: "code_run",
    detail: meta.detail,
    isError,
    errorKind,
    errorHeadline,
    errorStack,
    resultText,
    resultTable,
    logs: allLogs.slice(0, MAX_LOG_LINES),
    totalLogs: allLogs.length,
    untrustedSource,
    truncated,
    raw,
  };
}

const SEARCH_HIT_HEAD = /^\[(\d+)\]\s+([^\n·]+?)\s+·\s+(.+?)\s+·\s+(\d{4}-\d{2}-\d{2})\s+·\s+(\S+)\s*$/;

const INTERNAL_SEARCH_ORIGIN = "https://vanr.internal";

function sanitizeSearchUrl(raw: string): { href: string | null; internal: boolean } {
  const trimmed = raw.trim();
  if (trimmed === "") return { href: null, internal: false };
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return { href: null, internal: false };
  }
  if (
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    !trimmed.includes("\\") &&
    !/\s/.test(trimmed)
  ) {
    try {
      if (new URL(trimmed, INTERNAL_SEARCH_ORIGIN).origin === INTERNAL_SEARCH_ORIGIN) {
        return { href: trimmed, internal: true };
      }
    } catch {
      return { href: null, internal: false };
    }
    return { href: null, internal: false };
  }
  if (isSafeHref(trimmed)) {
    return { href: trimmed, internal: false };
  }
  return { href: null, internal: false };
}

/** Parses `search` tool result lines (`[N] kind · title · YYYY-MM-DD · url\nsnippet`) with fallback. */
export function parseSearchOutput(
  raw: string,
  meta: { key: string; detail: string | null; isError: boolean },
): SearchCardData | RawToolCardData {
  const { text, truncated } = stripCutMarker(raw);
  const trimmed = text.trim();
  if (meta.isError || trimmed === "") {
    return {
      kind: "raw",
      key: meta.key,
      tool: "search",
      detail: meta.detail,
      isError: meta.isError,
      truncated,
      raw,
    };
  }
  if (trimmed === "No results.") {
    return {
      kind: "search",
      key: meta.key,
      tool: "search",
      detail: meta.detail,
      hits: [],
      totalHits: 0,
      empty: true,
      truncated: false,
      raw,
    };
  }

  const hits: SearchHitCardItem[] = [];
  const lines = text.split("\n");
  let lastNonEmpty = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if ((lines[i] ?? "").trim() !== "") {
      lastNonEmpty = i;
      break;
    }
  }
  let current: {
    rank: number;
    sourceKind: string;
    title: string;
    date: string;
    href: string | null;
    internal: boolean;
    snippetLines: string[];
  } | null = null;

  const flush = () => {
    if (current === null) return;
    hits.push({
      rank: current.rank,
      sourceKind: current.sourceKind,
      title: current.title,
      date: current.date,
      href: current.href,
      internal: current.internal,
      snippet: clampText(current.snippetLines.join(" ").trim(), MAX_SNIPPET_CHARS),
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = SEARCH_HIT_HEAD.exec(line);
    if (match !== null) {
      flush();
      // If truncation landed on the last header line itself, its URL may be cut mid-path.
      const link =
        truncated && i === lastNonEmpty ? { href: null, internal: false } : sanitizeSearchUrl(match[5] ?? "");
      current = {
        rank: Number.parseInt(match[1] ?? "0", 10),
        sourceKind: (match[2] ?? "").trim(),
        title: (match[3] ?? "").trim(),
        date: match[4] ?? "",
        href: link.href,
        internal: link.internal,
        snippetLines: [],
      };
    } else if (current !== null) {
      if (line.trim() !== "") current.snippetLines.push(line.trim());
    }
  }
  flush();

  if (hits.length === 0) {
    return {
      kind: "raw",
      key: meta.key,
      tool: "search",
      detail: meta.detail,
      isError: meta.isError,
      truncated,
      raw,
    };
  }

  return {
    kind: "search",
    key: meta.key,
    tool: "search",
    detail: meta.detail,
    hits: hits.slice(0, MAX_SEARCH_HITS),
    totalHits: hits.length,
    empty: false,
    truncated,
    raw,
  };
}

export function toPluginCardData(
  card: PluginCard,
  meta: { key: string; tool: string; detail: string | null; raw: string; truncated?: boolean },
): PluginStructuredCardData {
  const table: PreviewTable | null = card.table
    ? {
        columns: card.table.columns.slice(0, MAX_TABLE_COLUMNS),
        rows: card.table.rows.slice(0, MAX_TABLE_ROWS).map((row) => row.slice(0, MAX_TABLE_COLUMNS)),
        totalColumns: card.table.columns.length,
        parsedRowCount: card.table.rows.length,
      }
    : null;

  return {
    kind: "plugin_card",
    key: meta.key,
    tool: meta.tool,
    detail: meta.detail,
    card,
    table,
    truncated: meta.truncated ?? false,
    raw: meta.raw,
  };
}

export function parsePluginEnvelope(
  value: unknown,
): { plugin: string; installationId: string; tool: string; card: PluginCard } | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.plugin !== "string" ||
    value.plugin.trim() === "" ||
    typeof value.installationId !== "string" ||
    value.installationId.trim() === "" ||
    typeof value.tool !== "string" ||
    value.tool.trim() === ""
  ) {
    return null;
  }
  const card = parsePluginCard(value.card);
  if (card === null) return null;
  return {
    plugin: value.plugin.trim(),
    installationId: value.installationId.trim(),
    tool: value.tool.trim(),
    card,
  };
}

const DIRECT_PLUGIN_TOOL_RE = /^plugin_[a-z0-9][a-z0-9_-]{0,23}__[a-zA-Z0-9_-]{1,32}$/;
const PLUGIN_SERVICE_RE = /^plugin:([a-zA-Z0-9_-]+)$/;
const PLUGIN_DETAIL_RE = /^plugin:([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/;

export function parsePluginServiceRef(service: string): string | null {
  const match = PLUGIN_SERVICE_RE.exec(service.trim());
  return match?.[1] ?? null;
}

function parseConnectorPluginRef(
  detail: string | null,
  input: string | null | undefined,
): { installationId: string; action: string } | null {
  let fromDetail: { installationId: string; action: string } | null = null;
  if (typeof detail === "string" && detail.trim() !== "") {
    const match = PLUGIN_DETAIL_RE.exec(detail.trim());
    if (!match?.[1] || !match[2]) return null;
    fromDetail = { installationId: match[1], action: match[2] };
  }

  let fromInput: { installationId: string; action: string } | null = null;
  if (typeof input === "string" && input.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(input);
      if (isPlainObject(parsed)) {
        const service = typeof parsed.service === "string" ? parsed.service : "";
        const action = typeof parsed.action === "string" ? parsed.action.trim() : "";
        const installationId = parsePluginServiceRef(service);
        if (installationId === null || action === "") return null;
        fromInput = { installationId, action };
      }
    } catch {
      return null;
    }
  }

  if (fromDetail !== null && fromInput !== null) {
    if (fromDetail.installationId !== fromInput.installationId || fromDetail.action !== fromInput.action) {
      return null;
    }
    return fromDetail;
  }
  return fromDetail ?? fromInput;
}

export function parsePluginCardOutput(
  raw: string,
  meta: { key: string; tool: string; detail: string | null; input?: string | null; isError: boolean },
): PluginStructuredCardData | null {
  if (meta.isError) return null;
  const isDirectPlugin = meta.tool.length <= 64 && DIRECT_PLUGIN_TOOL_RE.test(meta.tool);
  const connectorRef =
    meta.tool === "connector_read" ? parseConnectorPluginRef(meta.detail, meta.input) : null;
  if (!isDirectPlugin && connectorRef === null) return null;
  const { text, truncated } = stripCutMarker(raw);
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (connectorRef !== null) {
    const env = parsePluginEnvelope(parsed);
    if (env === null) return null;
    if (env.installationId !== connectorRef.installationId || env.tool !== connectorRef.action) {
      return null;
    }
    return toPluginCardData(env.card, {
      key: meta.key,
      tool: `plugin_${env.plugin}__${env.tool}`,
      detail: env.plugin,
      raw,
      truncated,
    });
  }

  const card = parsePluginCard(parsed);
  if (card === null) return null;
  return toPluginCardData(card, { ...meta, raw, truncated });
}

export function parseToolCards(steps: readonly LiveStep[]): ParsedToolCard[] {
  const out: ParsedToolCard[] = [];
  for (const step of steps) {
    if (step.kind !== "tool" || step.running || step.output === null) continue;
    const meta = { key: step.key, detail: step.detail, isError: step.isError };
    if (step.tool === "query_base") {
      out.push(parseQueryBaseOutput(step.output, meta));
      continue;
    }
    if (step.tool === "code_run") {
      out.push(parseCodeRunOutput(step.output, meta));
      continue;
    }
    if (step.tool === "search") {
      out.push(parseSearchOutput(step.output, meta));
      continue;
    }
    const pluginCard = parsePluginCardOutput(step.output, {
      ...meta,
      tool: step.tool,
      input: step.input,
    });
    if (pluginCard !== null) out.push(pluginCard);
  }
  return out;
}
