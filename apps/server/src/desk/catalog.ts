import type { CatalogFilters, CatalogLookupResult, CatalogQuery } from "@vanr/desk-runtime";
import type { schema } from "@vanr/engine/db";
import type { AppDeps } from "../context";
import {
  compactCatalogCode,
  type ExtractedIdentifiers,
  extractIdentifiers,
  extractQueryHints,
  isIdentifierOnlyQuery,
  isSpaceOrNumericQuery,
  type NumericFilterRole,
  normalizeCatalogText,
  numericSuffixOf,
  parseCatalogNumber,
  parseUrlToken,
  type QueryHints,
  STANDALONE_NUMERIC_RE,
  stripDiacritics,
  stripFillerTokens,
  tokenizeAll,
  tokenizeCatalogText,
} from "./catalog-normalize";
import {
  type DeskCatalogProjectedColumn,
  type DeskCatalogProjectedEntry,
  type DeskCatalogSnapshot,
  DeskCatalogUnavailableError,
  loadDeskCatalogSnapshot,
} from "./catalog-projection";

export { compactCatalogCode, normalizeCatalogText, parseCatalogNumber, stripDiacritics, tokenizeCatalogText };

type BridgeRow = typeof schema.externalBridges.$inferSelect;
type ColumnRole = "title" | "code" | "url" | "type" | "location" | "price" | "rooms" | "area" | "text";

const ROLE_PATTERNS: readonly [ColumnRole, readonly string[]][] = [
  ["code", ["codigo", "code", "cod", "ref", "referencia", "reference", "sku", "id", "identificador"]],
  ["url", ["url", "link", "slug", "permalink", "site", "pagina", "page"]],
  ["type", ["tipo", "type", "categoria", "category", "modalidade", "finalidade"]],
  [
    "location",
    [
      "bairro",
      "neighborhood",
      "regiao",
      "region",
      "cidade",
      "city",
      "localizacao",
      "location",
      "endereco",
      "address",
      "zona",
    ],
  ],
  ["price", ["preco", "price", "valor", "value", "aluguel", "rent", "venda", "sale"]],
  [
    "rooms",
    ["quartos", "quarto", "dorm", "dorms", "dormitorio", "dormitorios", "rooms", "bedrooms", "bedroom"],
  ],
  ["area", ["area", "metragem", "m2", "sqm", "size"]],
  ["title", ["titulo", "title", "nome", "name", "imovel", "produto", "product", "servico", "service"]],
];

const PRICE_TOKENS = new Set(["preco", "price", "valor", "value", "aluguel", "rent", "venda", "sale"]);
const PRICE_EXCLUDED_TOKENS = new Set([
  "condominio",
  "iptu",
  "taxa",
  "fee",
  "m2",
  "sqm",
  "metro",
  "area",
  "metragem",
]);
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const SCORE_EPSILON = 1e-9;

function columnRoleOf(col: DeskCatalogProjectedColumn): ColumnRole {
  if (col.type === "url") return "url";
  const tokens = tokenizeAll(normalizeCatalogText(col.name));
  if (!tokens.length) return "text";
  const tokenSet = new Set(tokens);
  const hasPriceToken = tokens.some((t) => PRICE_TOKENS.has(t));
  const hasPriceExclusion = tokens.some((t) => PRICE_EXCLUDED_TOKENS.has(t));
  if (hasPriceToken && hasPriceExclusion) return "text";
  for (const [role, aliases] of ROLE_PATTERNS) {
    if (aliases.some((alias) => tokenSet.has(alias))) return role;
  }
  return "text";
}

interface IndexedEntry {
  entry: DeskCatalogProjectedEntry;
  originalIndex: number;
  urls: Set<string>;
  strongCodes: Set<string>;
  textCodes: Set<string>;
  weakNumericCodes: Set<string>;
  titleNorms: Set<string>;
  titleCompacts: Set<string>;
  titleText: string;
  codeText: string;
  bodyText: string;
  titleTokens: Set<string>;
  codeTokens: Set<string>;
  tf: Map<string, number>;
  docLen: number;
  roles: ReadonlyMap<ColumnRole, readonly string[]>;
}

function indexEntry(entry: DeskCatalogProjectedEntry, originalIndex: number): IndexedEntry {
  const urls = new Set<string>();
  const strongCodes = new Set<string>();
  const textCodes = new Set<string>();
  const weakNumericCodes = new Set<string>();
  const titleNorms = new Set<string>();
  const titleCompacts = new Set<string>();
  const titleParts: string[] = [];
  const codeParts: string[] = [];
  const bodyParts: string[] = [];
  const roles = new Map<ColumnRole, string[]>();

  for (const col of entry.columns) {
    const role = columnRoleOf(col);
    const list = roles.get(role) ?? [];
    list.push(col.name);
    roles.set(role, list);
    if (!col.searchable) continue;
    const text = entry.searchableText[col.name];
    if (!text) continue;
    const norm = normalizeCatalogText(text);
    const compact = compactCatalogCode(text);
    bodyParts.push(norm);
    const ids = extractIdentifiers(text, "document");
    for (const u of ids.urls) urls.add(u);
    for (const c of ids.strongCodes) strongCodes.add(c);
    for (const c of ids.textCodes) textCodes.add(c);
    for (const w of ids.weakNumericCodes) weakNumericCodes.add(w);
    if (role === "title") {
      titleParts.push(norm);
      if (norm) titleNorms.add(norm);
      if (compact) titleCompacts.add(compact);
    } else if (role === "code") {
      codeParts.push(norm);
      if (compact && compact.length <= 40) {
        strongCodes.add(compact);
        const num = numericSuffixOf(compact);
        if (num) weakNumericCodes.add(num);
        if (STANDALONE_NUMERIC_RE.test(compact)) weakNumericCodes.add(compact);
      }
    } else if (role === "url") {
      codeParts.push(norm);
      const parsed = parseUrlToken(text);
      if (parsed) {
        urls.add(parsed.canonical);
        for (const c of parsed.codes) strongCodes.add(c);
        for (const w of parsed.weakNumericCodes) weakNumericCodes.add(w);
      }
    }
  }

  const bodyText = bodyParts.filter(Boolean).join(" ");
  const titleText = titleParts.filter(Boolean).join(" ");
  const codeText = codeParts.filter(Boolean).join(" ");
  const tokens = tokenizeCatalogText(bodyText);
  const tf = new Map<string, number>();
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return {
    entry,
    originalIndex,
    urls,
    strongCodes,
    textCodes,
    weakNumericCodes,
    titleNorms,
    titleCompacts,
    titleText,
    codeText,
    bodyText,
    titleTokens: new Set(tokenizeCatalogText(titleText)),
    codeTokens: new Set(tokenizeCatalogText(codeText)),
    tf,
    docLen: tokens.length,
    roles,
  };
}

function valuesForRole(doc: IndexedEntry, role: ColumnRole): unknown[] {
  const names = doc.roles.get(role);
  if (!names?.length) return [];
  return names.map((n) => doc.entry.values[n]).filter((v) => v !== null && v !== undefined);
}

function matchesTextFilter(doc: IndexedEntry, role: ColumnRole, target: string, strict: boolean): boolean {
  const vals = valuesForRole(doc, role);
  if (!vals.length) return !strict;
  const targetNorm = normalizeCatalogText(target);
  const targetTokens = tokenizeCatalogText(targetNorm);
  return vals.some((v) => {
    const valNorm = normalizeCatalogText(String(v));
    if (!valNorm) return false;
    if (valNorm === targetNorm || valNorm.includes(targetNorm)) return true;
    if (!targetTokens.length) return false;
    const valSet = new Set(tokenizeCatalogText(valNorm));
    return targetTokens.every((t) => valSet.has(t));
  });
}

function matchesNumericFilter(
  doc: IndexedEntry,
  role: NumericFilterRole,
  bounds: { min?: number; max?: number; exact?: number },
  strict: boolean,
): boolean {
  const vals = valuesForRole(doc, role);
  if (!vals.length) return !strict;
  const nums = vals.map((v) => parseCatalogNumber(v, role)).filter((n): n is number => n !== null);
  if (!nums.length) return !strict;
  return nums.some((n) => {
    if (bounds.exact !== undefined && n !== bounds.exact) return false;
    if (bounds.min !== undefined && n < bounds.min) return false;
    if (bounds.max !== undefined && n > bounds.max) return false;
    return true;
  });
}

function explicitFiltersSupported(
  docs: readonly IndexedEntry[],
  explicit: CatalogFilters | undefined,
): boolean {
  if (!explicit) return true;
  const hasText = (role: ColumnRole) =>
    docs.some((doc) => valuesForRole(doc, role).some((v) => normalizeCatalogText(String(v)).length > 0));
  const hasNum = (role: NumericFilterRole) =>
    docs.some((doc) => valuesForRole(doc, role).some((v) => parseCatalogNumber(v, role) !== null));
  if (explicit.type !== undefined && !hasText("type")) return false;
  if (explicit.location !== undefined && !hasText("location")) return false;
  if ((explicit.minPrice !== undefined || explicit.maxPrice !== undefined) && !hasNum("price")) return false;
  if ((explicit.minRooms !== undefined || explicit.maxRooms !== undefined) && !hasNum("rooms")) return false;
  if ((explicit.minArea !== undefined || explicit.maxArea !== undefined) && !hasNum("area")) return false;
  return true;
}

function passesStructuredFilters(
  doc: IndexedEntry,
  explicit: CatalogFilters | undefined,
  implicit: QueryHints,
): boolean {
  if (explicit) {
    if (explicit.type !== undefined && !matchesTextFilter(doc, "type", explicit.type, true)) return false;
    if (explicit.location !== undefined && !matchesTextFilter(doc, "location", explicit.location, true)) {
      return false;
    }
    if (
      (explicit.minPrice !== undefined || explicit.maxPrice !== undefined) &&
      !matchesNumericFilter(doc, "price", { min: explicit.minPrice, max: explicit.maxPrice }, true)
    ) {
      return false;
    }
    if (
      (explicit.minRooms !== undefined || explicit.maxRooms !== undefined) &&
      !matchesNumericFilter(doc, "rooms", { min: explicit.minRooms, max: explicit.maxRooms }, true)
    ) {
      return false;
    }
    if (
      (explicit.minArea !== undefined || explicit.maxArea !== undefined) &&
      !matchesNumericFilter(doc, "area", { min: explicit.minArea, max: explicit.maxArea }, true)
    ) {
      return false;
    }
  }
  const imp = implicit.filters;
  if (imp.type !== undefined && !matchesTextFilter(doc, "type", imp.type, false)) return false;
  if (imp.location !== undefined && !matchesTextFilter(doc, "location", imp.location, false)) return false;
  if (
    (imp.minPrice !== undefined || imp.maxPrice !== undefined) &&
    !matchesNumericFilter(doc, "price", { min: imp.minPrice, max: imp.maxPrice }, false)
  ) {
    return false;
  }
  if (
    (imp.minRooms !== undefined || imp.maxRooms !== undefined || implicit.exactRooms !== undefined) &&
    !matchesNumericFilter(
      doc,
      "rooms",
      { min: imp.minRooms, max: imp.maxRooms, exact: implicit.exactRooms },
      false,
    )
  ) {
    return false;
  }
  if (
    (imp.minArea !== undefined || imp.maxArea !== undefined) &&
    !matchesNumericFilter(doc, "area", { min: imp.minArea, max: imp.maxArea }, false)
  ) {
    return false;
  }
  return true;
}

function hasAnyStructuredFilter(explicit: CatalogFilters | undefined, implicit: QueryHints): boolean {
  return (
    Boolean(explicit && Object.keys(explicit).length > 0) ||
    Object.keys(implicit.filters).length > 0 ||
    implicit.exactRooms !== undefined
  );
}

function emptyResult(snapshot: DeskCatalogSnapshot, normalizedQuery: string): CatalogLookupResult {
  if (snapshot.truncatedSource) {
    return {
      status: "truncated",
      items: [],
      totalMatches: 0,
      normalizedQuery,
      reason: "catalog_scan_limit",
    };
  }
  if (snapshot.partialUnavailableReason) {
    return { status: "unavailable", items: [], reason: snapshot.partialUnavailableReason };
  }
  return { status: "not_found", items: [], totalMatches: 0, normalizedQuery };
}

function finalizeResult(
  items: IndexedEntry[],
  limit: number,
  snapshot: DeskCatalogSnapshot,
  normalizedQuery: string,
  exactMode: boolean,
): CatalogLookupResult {
  const truncatedReason = snapshot.truncatedSource ? "catalog_scan_limit" : snapshot.partialUnavailableReason;
  if (snapshot.truncatedSource || snapshot.partialUnavailableReason || items.length > limit) {
    return {
      status: "truncated",
      items: items.slice(0, limit).map((d) => d.entry.values),
      totalMatches: items.length,
      normalizedQuery,
      ...(truncatedReason ? { reason: truncatedReason } : {}),
    };
  }
  if (exactMode) {
    if (items.length === 1) {
      const only = items[0];
      return { status: "exact", items: only ? [only.entry.values] : [], totalMatches: 1, normalizedQuery };
    }
    return {
      status: "ambiguous",
      items: items.map((d) => d.entry.values),
      totalMatches: items.length,
      normalizedQuery,
    };
  }
  return {
    status: "matches",
    items: items.map((d) => d.entry.values),
    totalMatches: items.length,
    normalizedQuery,
  };
}

function findExactMatches(
  docs: readonly IndexedEntry[],
  rawQuery: string,
  normQuery: string,
  ids: ExtractedIdentifiers,
  allowWeakNumeric: boolean,
  allowTextCodes: boolean,
): IndexedEntry[] {
  if (ids.urls.length > 0) {
    const urlHits = docs.filter((d) => ids.urls.some((u) => d.urls.has(u)));
    if (urlHits.length > 0) return urlHits;
  }
  const strongQueryCodes = [...new Set([...ids.strongCodes, ...ids.textCodes])];
  if (strongQueryCodes.length > 0) {
    const strongHits = docs.filter((d) => strongQueryCodes.some((c) => d.strongCodes.has(c)));
    if (strongHits.length > 0) return strongHits;
    if (allowTextCodes) {
      const textCodeHits = docs.filter((d) => strongQueryCodes.some((c) => d.textCodes.has(c)));
      if (textCodeHits.length > 0) return textCodeHits;
    }
  }
  if (ids.spaceCodes.length > 0) {
    const spaceStrongHits = docs.filter((d) => ids.spaceCodes.some((c) => d.strongCodes.has(c)));
    if (spaceStrongHits.length > 0) return spaceStrongHits;
  }
  const trimmed = rawQuery.trim();
  const weakKeys = new Set<string>(ids.hasPrefixedQueryCode ? [] : ids.weakNumericCodes);
  if (!ids.hasPrefixedQueryCode && STANDALONE_NUMERIC_RE.test(trimmed)) weakKeys.add(trimmed);
  if (allowWeakNumeric && weakKeys.size > 0) {
    const weakHits = docs.filter((d) => {
      for (const key of weakKeys) if (d.weakNumericCodes.has(key)) return true;
      return false;
    });
    if (weakHits.length > 0) return weakHits;
  }
  if (normQuery) {
    const compactQuery = compactCatalogCode(normQuery);
    const titleHits = docs.filter(
      (d) => d.titleNorms.has(normQuery) || (compactQuery.length > 0 && d.titleCompacts.has(compactQuery)),
    );
    if (titleHits.length > 0) return titleHits;
  }
  return [];
}

function rankLexically(
  docs: readonly IndexedEntry[],
  phrase: string,
  tokens: readonly string[],
  requireAllTokens: boolean,
): { doc: IndexedEntry; score: number; matched: number }[] {
  const uniqueTokens = [...new Set(tokens)];
  if (!uniqueTokens.length || !docs.length) return [];
  const totalDocs = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.docLen, 0) / totalDocs || 1;
  const df = new Map<string, number>();
  for (const qt of uniqueTokens) {
    let count = 0;
    for (const doc of docs) {
      if (doc.tf.has(qt)) count++;
      else if (qt.length >= 3) {
        for (const dt of doc.tf.keys()) {
          if (dt.startsWith(qt)) {
            count++;
            break;
          }
        }
      }
    }
    df.set(qt, count);
  }
  const ranked: { doc: IndexedEntry; score: number; matched: number }[] = [];
  for (const doc of docs) {
    let score = 0;
    let matched = 0;
    for (const qt of uniqueTokens) {
      const freq = doc.tf.get(qt) ?? 0;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
      if (freq > 0) {
        matched++;
        const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / avgdl));
        score += idf * ((freq * (BM25_K1 + 1)) / denom);
        if (doc.titleTokens.has(qt)) score += 0.8;
        if (doc.codeTokens.has(qt)) score += 1.2;
      } else if (qt.length >= 3) {
        let matchedPrefix = false;
        for (const dt of doc.tf.keys()) {
          if (dt.startsWith(qt)) {
            matchedPrefix = true;
            break;
          }
        }
        if (matchedPrefix) {
          matched++;
          score += 0.65 * idf;
          for (const tt of doc.titleTokens) {
            if (tt.startsWith(qt)) {
              score += 0.4;
              break;
            }
          }
        } else if (qt.length >= 4 && doc.codeText.includes(qt)) {
          matched++;
          score += 0.5 * idf;
        }
      }
    }
    if (matched === 0) continue;
    if (requireAllTokens && matched < uniqueTokens.length) continue;
    if (uniqueTokens.length >= 2 && phrase) {
      if (doc.titleText.includes(phrase)) score += 2.5;
      else if (doc.bodyText.includes(phrase)) score += 1.2;
    }
    score *= 0.5 + 0.5 * (matched / uniqueTokens.length);
    ranked.push({ doc, score, matched });
  }
  ranked.sort((a, b) => {
    if (Math.abs(b.score - a.score) > SCORE_EPSILON) return b.score - a.score;
    if (b.matched !== a.matched) return b.matched - a.matched;
    return a.doc.entry.viewOrder - b.doc.entry.viewOrder || a.doc.originalIndex - b.doc.originalIndex;
  });
  return ranked;
}

export function searchCatalogSnapshot(
  snapshot: DeskCatalogSnapshot,
  query: CatalogQuery,
): CatalogLookupResult {
  if (snapshot.unavailableReason) {
    return { status: "unavailable", items: [], reason: snapshot.unavailableReason };
  }
  const rawQuery = query.query.trim();
  const ids = extractIdentifiers(rawQuery, "query");
  const identifierOnly = isIdentifierOnlyQuery(ids);
  const normQuery =
    ids.urls.length === 1 && identifierOnly ? (ids.urls[0] as string) : normalizeCatalogText(rawQuery);
  if (!snapshot.entries.length) return emptyResult(snapshot, normQuery);

  const allDocs = snapshot.entries.map((entry, idx) => indexEntry(entry, idx));
  if (!explicitFiltersSupported(allDocs, query.filters)) {
    return { status: "unavailable", items: [], reason: "filter_not_supported" };
  }
  const implicit = extractQueryHints(ids.strippedFromUrls);
  const filteredDocs = allDocs.filter((doc) => passesStructuredFilters(doc, query.filters, implicit));
  if (!filteredDocs.length) return emptyResult(snapshot, normQuery);

  const allowWeakNumeric = identifierOnly || STANDALONE_NUMERIC_RE.test(rawQuery);
  const exactHits = findExactMatches(
    filteredDocs,
    rawQuery,
    normQuery,
    ids,
    allowWeakNumeric,
    identifierOnly,
  );
  if (exactHits.length > 0) {
    const sorted = [...exactHits].sort(
      (a, b) => a.entry.viewOrder - b.entry.viewOrder || a.originalIndex - b.originalIndex,
    );
    return finalizeResult(sorted, query.limit, snapshot, normQuery, true);
  }
  if (identifierOnly) return emptyResult(snapshot, normQuery);

  const residualTokens = tokenizeCatalogText(implicit.residualText);
  const fullTokens = tokenizeCatalogText(ids.strippedFromUrls);
  const rawSearchTokens = residualTokens.length > 0 ? residualTokens : fullTokens;
  const searchPhrase = normalizeCatalogText(
    residualTokens.length > 0 ? implicit.residualText : ids.strippedFromUrls,
  );
  if (hasAnyStructuredFilter(query.filters, implicit) && residualTokens.length === 0) {
    const ordered = [...filteredDocs].sort(
      (a, b) => a.entry.viewOrder - b.entry.viewOrder || a.originalIndex - b.originalIndex,
    );
    return finalizeResult(ordered, query.limit, snapshot, normQuery, false);
  }

  const requireAll = isSpaceOrNumericQuery(rawQuery, ids);
  const searchTokens = requireAll ? stripFillerTokens(rawSearchTokens) : rawSearchTokens;
  const ranked = rankLexically(filteredDocs, searchPhrase, searchTokens, requireAll);
  if (!ranked.length) return emptyResult(snapshot, normQuery);
  return finalizeResult(
    ranked.map((r) => r.doc),
    query.limit,
    snapshot,
    normQuery,
    false,
  );
}

export async function searchDeskCatalog(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "id" | "deskConfig">,
  snap: { workspaceId: string; bridgeId: string; sectorId: string },
  query: CatalogQuery,
  signal: AbortSignal,
): Promise<CatalogLookupResult> {
  try {
    const snapshot = await loadDeskCatalogSnapshot(deps, bridge, snap, signal);
    return searchCatalogSnapshot(snapshot, query);
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    if (err instanceof DeskCatalogUnavailableError) {
      return { status: "unavailable", items: [], reason: err.reason };
    }
    throw err;
  }
}
