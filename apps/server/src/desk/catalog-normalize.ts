import type { CatalogFilters } from "@vanr/desk-runtime";

export const STOPWORDS = new Set([
  "a",
  "as",
  "o",
  "os",
  "um",
  "uma",
  "uns",
  "umas",
  "de",
  "da",
  "do",
  "das",
  "dos",
  "e",
  "em",
  "na",
  "no",
  "nas",
  "nos",
  "com",
  "sem",
  "para",
  "por",
  "que",
  "the",
  "an",
  "and",
  "or",
  "for",
  "with",
  "in",
  "on",
  "of",
  "to",
  "is",
  "at",
  "by",
]);

const NON_CODE_UNITS = new Set([
  "quarto",
  "quartos",
  "dorm",
  "dorms",
  "dormitorio",
  "dormitorios",
  "suite",
  "suites",
  "banheiro",
  "banheiros",
  "wc",
  "vaga",
  "vagas",
  "m",
  "m2",
  "sqm",
  "km",
  "kg",
  "cm",
  "mm",
  "mil",
  "milhao",
  "milhoes",
  "mi",
  "k",
  "reais",
  "brl",
  "usd",
  "eur",
  "ano",
  "anos",
  "mes",
  "meses",
  "dia",
  "dias",
  "hora",
  "horas",
  "h",
  "hs",
  "min",
  "andar",
  "andares",
  "bloco",
  "torre",
  "apto",
  "apt",
  "casa",
  "sala",
  "lote",
  "un",
  "unidade",
  "unidades",
  "pessoa",
  "pessoas",
]);

const FILLER_QUERY_WORDS = new Set([
  "quero",
  "ver",
  "saber",
  "sobre",
  "info",
  "informacoes",
  "preco",
  "valor",
  "tem",
  "voce",
  "voces",
  "ola",
  "oi",
  "bom",
  "dia",
  "boa",
  "tarde",
  "noite",
  "vi",
  "esse",
  "essa",
  "este",
  "esta",
  "link",
  "url",
  "site",
  "imovel",
  "item",
  "produto",
  "codigo",
  "cod",
  "ref",
  "referencia",
  "code",
  "sku",
  "id",
  "numero",
  "num",
]);

const EXTRA_NON_CODE_PREFIXES = new Set([
  "ate",
  "max",
  "min",
  "rua",
  "av",
  "tel",
  "cel",
  "cep",
  "piso",
  "loja",
  "box",
  "qtd",
  "und",
  "sob",
  "aos",
  "all",
  "per",
  "up",
]);

const URL_QUERY_CODE_KEYS = new Set([
  "id",
  "ref",
  "cod",
  "codigo",
  "code",
  "sku",
  "imovel",
  "item",
  "produto",
]);

const FULL_URL_RE = /https?:\/\/[^\s<>"{}|\\^`]+/gi;
const BARE_URL_RE = /(?:^|[\s,(])([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/[^\s<>"{}|\\^`]*)/gi;
const EXPLICIT_REF_RE =
  /(?:^|[\s,(;/#])(?:ref(?:erencia)?|cod(?:igo)?|code|sku|id)(?:\s*[:=#-]\s*|\s+)([a-z0-9][a-z0-9_-]{0,31})/gi;
const HASH_CODE_RE = /(?:^|[\s,(])#([a-z0-9][a-z0-9_-]{0,31})/gi;
const SEPARATED_CODE_RE = /\b([a-z]{1,4})([\s_-]+)(\d{1,10}[a-z0-9]{0,4})\b/gi;
const COMPACT_ALPHA_NUM_RE = /\b([a-z]{1,8}\d{1,10}[a-z0-9]*|\d{1,10}[a-z]{1,4}\d*)\b/gi;
const UNIT_SUFFIX_RE = /^\d+(?:q|qt|qts|d|m|m2|v|k|h|hs|x)$/;
export const STANDALONE_NUMERIC_RE = /^\d{1,12}$/;

const MAX_PRICE_RE =
  /(?:^|[\s,])(?:ate|max(?:imo)?|abaixo\s+de|no\s+max(?:imo)?|under|below)\s*(?:r\$\s*)?(\d+(?:[.,]\d+)*)\s*(milhoes|milhao|mi|mil|k)?(?=$|[\s,.;!?])/i;
const MIN_PRICE_RE =
  /(?:^|[\s,])(?:a\s+partir\s+de|acima\s+de|min(?:imo)?|pelo\s+menos|over|above)\s*(?:r\$\s*)?(\d+(?:[.,]\d+)*)\s*(milhoes|milhao|mi|mil|k)?(?=$|[\s,.;!?])/i;
const ROOMS_RE =
  /(?:^|[\s,])(\d{1,2})\s*(ou\s+mais|\+|mais)?\s*(?:quartos?|dormitorios?|dorms?|bedrooms?|rooms?)(?=$|[\s,.;!?])/i;
const EXPLICIT_TYPE_RE =
  /(?:^|[\s,])tipo\s*[:=]\s*([a-z0-9][a-z0-9 -]{0,40}?)(?=$|[,.;!?]|(?:\s+(?:bairro|regiao|ate|max|min)\b))/i;
const EXPLICIT_LOC_RE =
  /(?:^|[\s,])(?:bairro|regiao|cidade)\s*[:=]\s*([a-z0-9][a-z0-9 -]{0,60}?)(?=$|[,.;!?]|(?:\s+(?:tipo|ate|max|min)\b))/i;

export function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/\p{Diacritic}+/gu, "");
}

export function normalizeCatalogText(input: string): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function compactCatalogCode(input: string): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

export function tokenizeAll(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

export function tokenizeCatalogText(input: string): string[] {
  const all = tokenizeAll(normalizeCatalogText(input));
  const kept = all.filter((token) => !STOPWORDS.has(token));
  return kept.length > 0 ? kept : all;
}

export function numericSuffixOf(code: string): string | null {
  const match = /\d{2,}$/.exec(code);
  return match ? match[0] : null;
}

export interface ParsedUrlInfo {
  rawMatch: string;
  canonical: string;
  codes: string[];
  weakNumericCodes: string[];
}

export function parseUrlToken(rawUrl: string): ParsedUrlInfo | null {
  const trimmed = rawUrl.replace(/[),.;!?]+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let host = "";
  let path = "";
  let queryCodes: string[] = [];
  try {
    const parsed = new URL(withScheme);
    host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    path = parsed.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!URL_QUERY_CODE_KEYS.has(stripDiacritics(k).toLowerCase())) continue;
      const compact = compactCatalogCode(v);
      if (compact) queryCodes.push(compact);
    }
  } catch {
    const stripped =
      withScheme
        .replace(/^https?:\/\//i, "")
        .replace(/^www\./i, "")
        .split(/[?#]/)[0] ?? "";
    const slashIdx = stripped.indexOf("/");
    if (slashIdx < 0) return null;
    host = stripDiacritics(stripped.slice(0, slashIdx)).toLowerCase();
    path = stripDiacritics(stripped.slice(slashIdx))
      .toLowerCase()
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "");
    queryCodes = [];
  }
  if (!host) return null;
  const decodedPath = (() => {
    try {
      return decodeURIComponent(path);
    } catch {
      return path;
    }
  })();
  const normPath = stripDiacritics(decodedPath)
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  const canonical = `${host}${normPath}`;
  const codes = new Set<string>(queryCodes);
  const weakNumericCodes = new Set<string>();
  const segments = normPath.split("/").filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (!seg || !/\d/.test(seg)) continue;
    const compact = compactCatalogCode(seg);
    if (!compact || NON_CODE_UNITS.has(compact) || UNIT_SUFFIX_RE.test(compact)) continue;
    codes.add(compact);
    const num = numericSuffixOf(compact);
    if (num && num !== compact) weakNumericCodes.add(num);
    if (STANDALONE_NUMERIC_RE.test(compact)) weakNumericCodes.add(compact);
    break;
  }
  for (const qc of queryCodes) {
    const num = numericSuffixOf(qc);
    if (num && num !== qc) weakNumericCodes.add(num);
  }
  return {
    rawMatch: trimmed,
    canonical,
    codes: [...codes],
    weakNumericCodes: [...weakNumericCodes],
  };
}

function extractUrls(raw: string): ParsedUrlInfo[] {
  const found: ParsedUrlInfo[] = [];
  const seen = new Set<string>();
  for (const m of raw.matchAll(FULL_URL_RE)) {
    const parsed = parseUrlToken(m[0]);
    if (parsed && !seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      found.push(parsed);
    }
  }
  const withoutFull = raw.replace(FULL_URL_RE, " ");
  for (const m of withoutFull.matchAll(BARE_URL_RE)) {
    const candidate = `${m[1] ?? ""}${m[2] ?? ""}`;
    if (!candidate.includes("/")) continue;
    const parsed = parseUrlToken(candidate);
    if (parsed && !seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      found.push(parsed);
    }
  }
  return found;
}

function isValidMixedCode(raw: string): boolean {
  const compact = compactCatalogCode(raw);
  if (compact.length < 2 || compact.length > 40) return false;
  if (!/\d/.test(compact) || !/[a-z]/.test(compact)) return false;
  if (UNIT_SUFFIX_RE.test(compact)) return false;
  const parts = stripDiacritics(raw)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (parts.some((p) => NON_CODE_UNITS.has(p))) return false;
  return !NON_CODE_UNITS.has(compact);
}

export function parseCatalogNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const cleaned = stripDiacritics(raw).toLowerCase().trim();
  if (!cleaned) return null;
  const m =
    /^(?:r\$|brl|\$|usd|eur)?\s*(\d+(?:[.,]\d{1,3})*(?:[.,]\d+)?)\s*(milhoes|milhao|mi|mil|k)?$/i.exec(
      cleaned,
    );
  if (!m) return null;
  const numPart = m[1] ?? "";
  const unit = m[2]?.toLowerCase() ?? "";
  let parsed = Number.NaN;
  if (numPart.includes(",") && numPart.includes(".")) {
    const lastComma = numPart.lastIndexOf(",");
    const lastDot = numPart.lastIndexOf(".");
    const normalized =
      lastComma > lastDot ? numPart.replace(/\./g, "").replace(",", ".") : numPart.replace(/,/g, "");
    parsed = Number(normalized);
  } else if (numPart.includes(",")) {
    const parts = numPart.split(",");
    const last = parts.at(-1) ?? "";
    const normalized =
      parts.length === 2 && last.length !== 3 ? numPart.replace(",", ".") : numPart.replace(/,/g, "");
    parsed = Number(normalized);
  } else if (numPart.includes(".")) {
    const parts = numPart.split(".");
    const last = parts.at(-1) ?? "";
    const normalized = parts.length >= 2 && last.length === 3 ? numPart.replace(/\./g, "") : numPart;
    parsed = Number(normalized);
  } else {
    parsed = Number(numPart);
  }
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (unit === "milhao" || unit === "milhoes" || unit === "mi") return parsed * 1_000_000;
  if (unit === "mil" || unit === "k") return parsed * 1_000;
  return parsed;
}

export interface QueryHints {
  filters: CatalogFilters;
  exactRooms?: number;
  residualText: string;
}

export function extractQueryHints(raw: string): QueryHints {
  let working = stripDiacritics(raw).toLowerCase();
  const filters: CatalogFilters = {};
  let exactRooms: number | undefined;
  const maxMatch = MAX_PRICE_RE.exec(working);
  if (maxMatch) {
    const val = parseCatalogNumber(`${maxMatch[1] ?? ""} ${maxMatch[2] ?? ""}`.trim());
    if (val !== null) {
      filters.maxPrice = val;
      working = working.replace(maxMatch[0], " ");
    }
  }
  const minMatch = MIN_PRICE_RE.exec(working);
  if (minMatch) {
    const val = parseCatalogNumber(`${minMatch[1] ?? ""} ${minMatch[2] ?? ""}`.trim());
    if (val !== null) {
      filters.minPrice = val;
      working = working.replace(minMatch[0], " ");
    }
  }
  const roomsMatch = ROOMS_RE.exec(working);
  if (roomsMatch) {
    const count = Number(roomsMatch[1]);
    if (Number.isSafeInteger(count) && count >= 0 && count <= 100) {
      if (roomsMatch[2]) filters.minRooms = count;
      else exactRooms = count;
      working = working.replace(roomsMatch[0], " ");
    }
  }
  const typeMatch = EXPLICIT_TYPE_RE.exec(working);
  if (typeMatch?.[1]?.trim()) {
    filters.type = typeMatch[1].trim();
    working = working.replace(typeMatch[0], " ");
  }
  const locMatch = EXPLICIT_LOC_RE.exec(working);
  if (locMatch?.[1]?.trim()) {
    filters.location = locMatch[1].trim();
    working = working.replace(locMatch[0], " ");
  }
  if (
    filters.minPrice !== undefined &&
    filters.maxPrice !== undefined &&
    filters.minPrice > filters.maxPrice
  ) {
    delete filters.minPrice;
    delete filters.maxPrice;
  }
  return { filters, ...(exactRooms !== undefined ? { exactRooms } : {}), residualText: working.trim() };
}

export interface ExtractedIdentifiers {
  urls: string[];
  strongCodes: string[];
  textCodes: string[];
  weakNumericCodes: string[];
  strippedFromUrls: string;
}

export function extractIdentifiers(raw: string): ExtractedIdentifiers {
  const urls = extractUrls(raw);
  const urlSet = new Set(urls.map((u) => u.canonical));
  const strongCodes = new Set<string>();
  const textCodes = new Set<string>();
  const weakNumericCodes = new Set<string>();
  for (const u of urls) {
    for (const c of u.codes) strongCodes.add(c);
    for (const w of u.weakNumericCodes) weakNumericCodes.add(w);
  }
  let strippedFromUrls = raw;
  for (const u of urls) {
    strippedFromUrls = strippedFromUrls.replaceAll(u.rawMatch, " ");
  }
  const folded = stripDiacritics(strippedFromUrls).toLowerCase();
  for (const m of folded.matchAll(EXPLICIT_REF_RE)) {
    const candidate = compactCatalogCode(m[1] ?? "");
    if (!candidate || !/\d/.test(candidate) || NON_CODE_UNITS.has(candidate)) continue;
    strongCodes.add(candidate);
    if (STANDALONE_NUMERIC_RE.test(candidate)) weakNumericCodes.add(candidate);
    else {
      const num = numericSuffixOf(candidate);
      if (num) weakNumericCodes.add(num);
    }
  }
  for (const m of folded.matchAll(HASH_CODE_RE)) {
    const candidate = compactCatalogCode(m[1] ?? "");
    if (!candidate || !/\d/.test(candidate) || NON_CODE_UNITS.has(candidate)) continue;
    strongCodes.add(candidate);
    if (STANDALONE_NUMERIC_RE.test(candidate)) weakNumericCodes.add(candidate);
  }
  const codeScanText = stripDiacritics(extractQueryHints(strippedFromUrls).residualText).toLowerCase();
  for (const m of codeScanText.matchAll(SEPARATED_CODE_RE)) {
    const prefix = m[1] ?? "";
    const sep = m[2] ?? "";
    const suffix = m[3] ?? "";
    if (
      NON_CODE_UNITS.has(prefix) ||
      FILLER_QUERY_WORDS.has(prefix) ||
      STOPWORDS.has(prefix) ||
      (!/[-_]/.test(sep) && EXTRA_NON_CODE_PREFIXES.has(prefix))
    ) {
      continue;
    }
    const candidate = `${prefix}${suffix}`;
    if (!isValidMixedCode(candidate)) continue;
    textCodes.add(candidate);
    const num = numericSuffixOf(candidate);
    if (num) weakNumericCodes.add(num);
  }
  for (const m of codeScanText.matchAll(COMPACT_ALPHA_NUM_RE)) {
    const token = m[1] ?? "";
    if (!isValidMixedCode(token)) continue;
    textCodes.add(token);
    const num = numericSuffixOf(token);
    if (num) weakNumericCodes.add(num);
  }
  return {
    urls: [...urlSet],
    strongCodes: [...strongCodes],
    textCodes: [...textCodes],
    weakNumericCodes: [...weakNumericCodes],
    strippedFromUrls,
  };
}

export function isIdentifierOnlyQuery(rawQuery: string, ids: ExtractedIdentifiers): boolean {
  const hasId =
    ids.urls.length > 0 ||
    ids.strongCodes.length > 0 ||
    ids.textCodes.length > 0 ||
    STANDALONE_NUMERIC_RE.test(rawQuery.trim());
  if (!hasId) return false;
  const residual = tokenizeAll(normalizeCatalogText(ids.strippedFromUrls)).filter((token) => {
    if (STOPWORDS.has(token) || FILLER_QUERY_WORDS.has(token)) return false;
    if (STANDALONE_NUMERIC_RE.test(token)) return false;
    const compact = compactCatalogCode(token);
    if (ids.strongCodes.includes(compact) || ids.textCodes.includes(compact)) return false;
    return !ids.textCodes.some((code) => code.includes(token));
  });
  return residual.length === 0;
}
