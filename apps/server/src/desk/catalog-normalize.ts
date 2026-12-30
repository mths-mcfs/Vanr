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

const TRACKER_QUERY_KEYS = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "wbraid",
  "srsltid",
  "igsh",
  "igshid",
  "_gl",
  "_ga",
  "msclkid",
  "dclid",
  "yclid",
  "ttclid",
  "mc_cid",
  "mc_eid",
  "ref_src",
  "ref_url",
  "source",
  "src",
  "campaign",
  "medium",
  "channel",
  "share",
]);

const URL_CODE_KEY_RE = /^(?:p|ref|sku|code|cod(?:igo)?|imovel|item|produto|(?:.*_)?id(?:_.*)?)$/;

const isTrackerQueryKey = (key: string): boolean =>
  key.startsWith("utm_") || key.startsWith("gad_") || TRACKER_QUERY_KEYS.has(key);

const FULL_URL_RE = /https?:\/\/[^\s<>"{}|\\^`]+/gi;
const BARE_URL_RE = /(?:^|[\s,(])([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/[^\s<>"{}|\\^`]*)/gi;
const EXPLICIT_REF_RE =
  /(?:^|[\s,(;/#])(?:ref(?:erencia)?|cod(?:igo)?|code|sku|id)(?:\s*[:=#-]\s*|\s+)([a-z0-9][a-z0-9_-]{0,31})/gi;
const HASH_CODE_RE = /(?:^|[\s,(])#([a-z0-9][a-z0-9_-]{0,31})/gi;
const DELIMITED_CODE_RE = /\b([a-z]{1,6})[-_]+(\d{1,10}[a-z0-9]{0,4})\b/gi;
const COMPACT_ALPHA_NUM_RE = /\b([a-z]{1,8}\d{1,10}[a-z0-9]*|\d{1,10}[a-z]{1,4}\d*)\b/gi;
const SPACE_CODE_RE = /\b([a-z]{1,4})\s+(\d{1,10}[a-z0-9]{0,4})\b/gi;
const UNIT_SUFFIX_RE = /^\d+(?:q|qt|qts|d|m|m2|v|k|h|hs|x|gb|tb|mb|ml|l|kg|g|mg|cm|mm|km|w|hz|pol|o|a)$/;
export const STANDALONE_NUMERIC_RE = /^\d{1,12}$/;

const BARE_PRICE_TAIL_RE =
  /^(?=$|[\s,.;!?]*(?:$|reais\b|e\b|ou\b|com\b|sem\b|em\b|no\b|na\b|nos\b|nas\b|de\b|do\b|da\b|para\b|por\b|ate\b|min(?:imo)?\b|max(?:imo)?\b|bairro\b|regiao\b|cidade\b|tipo\b))/i;
const MAX_PRICE_RE =
  /(?:^|[\s,])(?:ate|no\s+max(?:imo)?|max(?:imo)?|abaixo\s+de|under|below)\s*(?:(r\$|brl|\$|usd|eur)\s*)?(\d+(?:[.,]\d+)*)(?![.,]?\d)\s*(milhoes|milhao|mi|mil|k)?(?=$|[\s,.;!?])/i;
const MIN_PRICE_RE =
  /(?:^|[\s,])(?:a\s+partir\s+de|acima\s+de|no\s+min(?:imo)?|min(?:imo)?|pelo\s+menos|over|above)\s*(?:(r\$|brl|\$|usd|eur)\s*)?(\d+(?:[.,]\d+)*)(?![.,]?\d)\s*(milhoes|milhao|mi|mil|k)?(?=$|[\s,.;!?])/i;
const RANGE_ROOMS_RE =
  /(?:^|[\s,])(\d{1,2})\s*(?:a|ate|-)\s*(\d{1,2})\s*(?:quartos?|dormitorios?|dorms?|bedrooms?|rooms?)(?=$|[\s,.;!?])/i;
const MAX_ROOMS_RE =
  /(?:^|[\s,])(?:ate|no\s+max(?:imo)?|max(?:imo)?|abaixo\s+de|under|below)\s*(\d{1,2})\s*(?:quartos?|dormitorios?|dorms?|bedrooms?|rooms?)(?=$|[\s,.;!?])/i;
const MIN_ROOMS_RE =
  /(?:^|[\s,])(?:a\s+partir\s+de|acima\s+de|no\s+min(?:imo)?|min(?:imo)?|pelo\s+menos|over|above)\s*(\d{1,2})\s*(?:quartos?|dormitorios?|dorms?|bedrooms?|rooms?)(?=$|[\s,.;!?])/i;
const ROOMS_RE =
  /(?:^|[\s,])(\d{1,2})\s*(ou\s+mais|\+|mais)?\s*(?:quartos?|dormitorios?|dorms?|bedrooms?|rooms?)(?=$|[\s,.;!?])/i;
const RANGE_AREA_RE =
  /(?:^|[\s,])(\d+(?:[.,]\d+)?)\s*(?:a|ate|-)\s*(\d+(?:[.,]\d+)?)\s*(?:m2|sqm|metros?\s+quadrados?|metros?)(?=$|[\s,.;!?])/i;
const MAX_AREA_RE =
  /(?:^|[\s,])(?:ate|no\s+max(?:imo)?|max(?:imo)?|abaixo\s+de|under|below)\s*(\d+(?:[.,]\d+)?)\s*(?:m2|sqm|metros?\s+quadrados?|metros?)(?=$|[\s,.;!?])/i;
const MIN_AREA_RE =
  /(?:^|[\s,])(?:a\s+partir\s+de|acima\s+de|no\s+min(?:imo)?|min(?:imo)?|pelo\s+menos|over|above)\s*(\d+(?:[.,]\d+)?)\s*(?:m2|sqm|metros?\s+quadrados?|metros?)(?=$|[\s,.;!?])/i;
const EXPLICIT_TYPE_RE =
  /(?:^|[\s,])tipo\s*[:=]\s*([a-z0-9][a-z0-9 -]{0,40}?)(?=$|[,.;!?]|(?:\s+(?:bairro|regiao|ate|max|min)\b))/i;
const EXPLICIT_LOC_RE =
  /(?:^|[\s,])(?:bairro|regiao|cidade)\s*[:=]\s*([a-z0-9][a-z0-9 -]{0,60}?)(?=$|[,.;!?]|(?:\s+(?:tipo|ate|max|min)\b))/i;

const PRICE_SUFFIX_RE = /(?:\s*(?:\/|\bpor\b|\bao\b)\s*(?:mes|ano|m|dia)|\s+(?:mensal|anual))$/i;
const AREA_SUFFIX_RE = /\s*(?:m2|sqm|metros?\s+quadrados?|metros?|m)$/i;
const ROOMS_SUFFIX_RE = /\s*(?:quartos?|dormitorios?|dorms?|suites?|bedrooms?|rooms?)$/i;

export type NumericFilterRole = "price" | "rooms" | "area";

export function stripDiacritics(input: string): string {
  return input
    .replace(/[ºª]/g, "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}+/gu, "");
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

function normalizeHashRoute(rawHash: string): string {
  const hash = rawHash.trim();
  if (!hash.startsWith("#/") && !hash.startsWith("#!/")) return "";
  const prefix = hash.startsWith("#!/") ? "#!/" : "#/";
  const rest = hash.slice(prefix.length);
  const qIdx = rest.indexOf("?");
  const rawRoute = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const rawQuery = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
  const decoded = (() => {
    try {
      return decodeURIComponent(rawRoute);
    } catch {
      return rawRoute;
    }
  })();
  const normRoute = stripDiacritics(decoded)
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const queryParts: [string, string][] = [];
  if (rawQuery) {
    const params = new URLSearchParams(rawQuery);
    for (const [k, v] of params.entries()) {
      const key = stripDiacritics(k).toLowerCase();
      if (!key || isTrackerQueryKey(key)) continue;
      const val = stripDiacritics(v).toLowerCase().trim();
      if (key === "ref" && !/\d/.test(val)) continue;
      if (val) queryParts.push([key, val]);
    }
    queryParts.sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    );
  }
  const canonicalHashQuery = queryParts.length ? `?${queryParts.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
  return normRoute || canonicalHashQuery ? `#/${normRoute}${canonicalHashQuery}` : "";
}

function collectCanonicalParams(
  entries: Iterable<[string, string]>,
  keptParams: [string, string][],
  queryCodes: string[],
): void {
  for (const [k, v] of entries) {
    const key = stripDiacritics(k).toLowerCase();
    if (!key || isTrackerQueryKey(key)) continue;
    const compact = compactCatalogCode(v);
    if (!compact) continue;
    if (key === "ref" && !/\d/.test(compact)) continue;
    keptParams.push([key, stripDiacritics(v).toLowerCase().trim()]);
    if (URL_CODE_KEY_RE.test(key) && /\d/.test(compact)) queryCodes.push(compact);
  }
}

export function parseUrlToken(rawUrl: string): ParsedUrlInfo | null {
  const trimmed = rawUrl.replace(/[),.;!?]+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let host = "";
  let path = "";
  let hash = "";
  const keptParams: [string, string][] = [];
  const queryCodes: string[] = [];
  try {
    const parsed = new URL(withScheme);
    host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    path = parsed.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    hash = parsed.hash;
    collectCanonicalParams(parsed.searchParams.entries(), keptParams, queryCodes);
  } catch {
    const withoutScheme = withScheme.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
    const hIdx = withoutScheme.indexOf("#");
    const beforeHash = hIdx >= 0 ? withoutScheme.slice(0, hIdx) : withoutScheme;
    hash = hIdx >= 0 ? withoutScheme.slice(hIdx) : "";
    const qIdx = beforeHash.indexOf("?");
    const beforeQuery = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
    const rawQuery = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : "";
    const slashIdx = beforeQuery.indexOf("/");
    if (slashIdx < 0) return null;
    host = stripDiacritics(beforeQuery.slice(0, slashIdx)).toLowerCase();
    path = stripDiacritics(beforeQuery.slice(slashIdx))
      .toLowerCase()
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "");
    if (rawQuery) {
      collectCanonicalParams(new URLSearchParams(rawQuery).entries(), keptParams, queryCodes);
    }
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
  const normHash = normalizeHashRoute(hash);
  keptParams.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  const canonicalQuery = keptParams.length ? `?${keptParams.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
  const canonical = `${host}${normPath}${canonicalQuery}${normHash}`;
  const codes = new Set<string>(queryCodes);
  const weakNumericCodes = new Set<string>();
  const pathForCodes = normHash ? (normHash.slice(1).split("?")[0] ?? "") : normPath;
  const segments = pathForCodes.split("/").filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (!seg || !/\d/.test(seg)) continue;
    const compact = compactCatalogCode(seg);
    if (!compact || NON_CODE_UNITS.has(compact) || UNIT_SUFFIX_RE.test(compact)) continue;
    codes.add(compact);
    if (STANDALONE_NUMERIC_RE.test(compact)) weakNumericCodes.add(compact);
    break;
  }
  for (const qc of queryCodes) {
    if (STANDALONE_NUMERIC_RE.test(qc)) weakNumericCodes.add(qc);
  }
  return { rawMatch: trimmed, canonical, codes: [...codes], weakNumericCodes: [...weakNumericCodes] };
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

export function parseCatalogNumber(raw: unknown, role?: NumericFilterRole): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  let cleaned = stripDiacritics(raw).toLowerCase().trim();
  if (!cleaned) return null;
  if (role === "price") cleaned = cleaned.replace(PRICE_SUFFIX_RE, "").trim();
  else if (role === "area") cleaned = cleaned.replace(AREA_SUFFIX_RE, "").trim();
  else if (role === "rooms") cleaned = cleaned.replace(ROOMS_SUFFIX_RE, "").trim();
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

  const rangeRooms = RANGE_ROOMS_RE.exec(working);
  if (rangeRooms) {
    const a = Number(rangeRooms[1]);
    const b = Number(rangeRooms[2]);
    if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a <= b) {
      filters.minRooms = a;
      filters.maxRooms = b;
      working = working.replace(rangeRooms[0], " ");
    }
  } else {
    const maxRooms = MAX_ROOMS_RE.exec(working);
    if (maxRooms) {
      const n = Number(maxRooms[1]);
      if (Number.isSafeInteger(n) && n >= 0 && n <= 100) {
        filters.maxRooms = n;
        working = working.replace(maxRooms[0], " ");
      }
    }
    const minRooms = MIN_ROOMS_RE.exec(working);
    if (minRooms) {
      const n = Number(minRooms[1]);
      if (Number.isSafeInteger(n) && n >= 0 && n <= 100) {
        filters.minRooms = n;
        working = working.replace(minRooms[0], " ");
      }
    }
    if (filters.maxRooms === undefined && filters.minRooms === undefined) {
      const roomsMatch = ROOMS_RE.exec(working);
      if (roomsMatch) {
        const count = Number(roomsMatch[1]);
        if (Number.isSafeInteger(count) && count >= 0 && count <= 100) {
          if (roomsMatch[2]) filters.minRooms = count;
          else exactRooms = count;
          working = working.replace(roomsMatch[0], " ");
        }
      }
    }
  }

  const rangeArea = RANGE_AREA_RE.exec(working);
  if (rangeArea) {
    const a = parseCatalogNumber(rangeArea[1], "area");
    const b = parseCatalogNumber(rangeArea[2], "area");
    if (a !== null && b !== null && a <= b) {
      filters.minArea = a;
      filters.maxArea = b;
      working = working.replace(rangeArea[0], " ");
    }
  } else {
    const maxArea = MAX_AREA_RE.exec(working);
    if (maxArea) {
      const val = parseCatalogNumber(maxArea[1], "area");
      if (val !== null) {
        filters.maxArea = val;
        working = working.replace(maxArea[0], " ");
      }
    }
    const minArea = MIN_AREA_RE.exec(working);
    if (minArea) {
      const val = parseCatalogNumber(minArea[1], "area");
      if (val !== null) {
        filters.minArea = val;
        working = working.replace(minArea[0], " ");
      }
    }
  }

  const maxMatch = MAX_PRICE_RE.exec(working);
  if (maxMatch) {
    const hasCurrencyOrUnit = Boolean(maxMatch[1] || maxMatch[3]);
    const tail = working.slice(maxMatch.index + maxMatch[0].length);
    if (hasCurrencyOrUnit || BARE_PRICE_TAIL_RE.test(tail)) {
      const val = parseCatalogNumber(`${maxMatch[2] ?? ""} ${maxMatch[3] ?? ""}`.trim(), "price");
      if (val !== null) {
        filters.maxPrice = val;
        working = working.replace(maxMatch[0], " ");
      }
    }
  }
  const minMatch = MIN_PRICE_RE.exec(working);
  if (minMatch) {
    const hasCurrencyOrUnit = Boolean(minMatch[1] || minMatch[3]);
    const tail = working.slice(minMatch.index + minMatch[0].length);
    if (hasCurrencyOrUnit || BARE_PRICE_TAIL_RE.test(tail)) {
      const val = parseCatalogNumber(`${minMatch[2] ?? ""} ${minMatch[3] ?? ""}`.trim(), "price");
      if (val !== null) {
        filters.minPrice = val;
        working = working.replace(minMatch[0], " ");
      }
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
  if (
    filters.minRooms !== undefined &&
    filters.maxRooms !== undefined &&
    filters.minRooms > filters.maxRooms
  ) {
    delete filters.minRooms;
    delete filters.maxRooms;
  }
  if (filters.minArea !== undefined && filters.maxArea !== undefined && filters.minArea > filters.maxArea) {
    delete filters.minArea;
    delete filters.maxArea;
  }
  return { filters, ...(exactRooms !== undefined ? { exactRooms } : {}), residualText: working.trim() };
}

export interface ExtractedIdentifiers {
  urls: string[];
  strongCodes: string[];
  textCodes: string[];
  spaceCodes: string[];
  weakNumericCodes: string[];
  hasPrefixedQueryCode: boolean;
  strippedFromUrls: string;
}

export function extractIdentifiers(raw: string, mode: "query" | "document"): ExtractedIdentifiers {
  const urls = extractUrls(raw);
  const urlSet = new Set(urls.map((u) => u.canonical));
  const strongCodes = new Set<string>();
  const textCodes = new Set<string>();
  const spaceCodes = new Set<string>();
  const weakNumericCodes = new Set<string>();
  let hasPrefixedQueryCode = false;
  for (const u of urls) {
    for (const c of u.codes) {
      strongCodes.add(c);
      if (/[a-z]/.test(c) && /\d/.test(c)) hasPrefixedQueryCode = true;
      if (mode === "document") {
        const num = numericSuffixOf(c);
        if (num) weakNumericCodes.add(num);
      }
    }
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
      hasPrefixedQueryCode = true;
      if (mode === "document") {
        const num = numericSuffixOf(candidate);
        if (num) weakNumericCodes.add(num);
      }
    }
  }
  for (const m of folded.matchAll(HASH_CODE_RE)) {
    const candidate = compactCatalogCode(m[1] ?? "");
    if (!candidate || !/\d/.test(candidate) || NON_CODE_UNITS.has(candidate)) continue;
    strongCodes.add(candidate);
    if (STANDALONE_NUMERIC_RE.test(candidate)) weakNumericCodes.add(candidate);
    else hasPrefixedQueryCode = true;
  }
  const codeScanText = stripDiacritics(extractQueryHints(strippedFromUrls).residualText).toLowerCase();
  for (const m of codeScanText.matchAll(DELIMITED_CODE_RE)) {
    const prefix = m[1] ?? "";
    const suffix = m[2] ?? "";
    if (NON_CODE_UNITS.has(prefix) || FILLER_QUERY_WORDS.has(prefix) || STOPWORDS.has(prefix)) continue;
    const candidate = `${prefix}${suffix}`;
    if (!isValidMixedCode(candidate)) continue;
    textCodes.add(candidate);
    hasPrefixedQueryCode = true;
    if (mode === "document") {
      const num = numericSuffixOf(candidate);
      if (num) weakNumericCodes.add(num);
    }
  }
  for (const m of codeScanText.matchAll(COMPACT_ALPHA_NUM_RE)) {
    const token = m[1] ?? "";
    if (!isValidMixedCode(token)) continue;
    textCodes.add(token);
    hasPrefixedQueryCode = true;
    if (mode === "document") {
      const num = numericSuffixOf(token);
      if (num) weakNumericCodes.add(num);
    }
  }
  if (mode === "query") {
    for (const m of codeScanText.matchAll(SPACE_CODE_RE)) {
      const prefix = m[1] ?? "";
      const suffix = m[2] ?? "";
      if (NON_CODE_UNITS.has(prefix) || FILLER_QUERY_WORDS.has(prefix) || STOPWORDS.has(prefix)) continue;
      const candidate = `${prefix}${suffix}`;
      if (!isValidMixedCode(candidate)) continue;
      spaceCodes.add(candidate);
    }
  }
  if (mode === "query" && hasPrefixedQueryCode) weakNumericCodes.clear();
  return {
    urls: [...urlSet],
    strongCodes: [...strongCodes],
    textCodes: [...textCodes],
    spaceCodes: [...spaceCodes],
    weakNumericCodes: [...weakNumericCodes],
    hasPrefixedQueryCode,
    strippedFromUrls,
  };
}

export function isIdentifierOnlyQuery(ids: ExtractedIdentifiers): boolean {
  const hasStrongId = ids.urls.length > 0 || ids.strongCodes.length > 0 || ids.textCodes.length > 0;
  if (!hasStrongId) return false;
  const residual = tokenizeAll(normalizeCatalogText(ids.strippedFromUrls)).filter((token) => {
    if (STOPWORDS.has(token) || FILLER_QUERY_WORDS.has(token)) return false;
    if (STANDALONE_NUMERIC_RE.test(token)) return false;
    const compact = compactCatalogCode(token);
    if (ids.strongCodes.includes(compact) || ids.textCodes.includes(compact)) return false;
    return !ids.textCodes.some((code) => code.includes(token));
  });
  return residual.length === 0;
}

export function stripFillerTokens(tokens: readonly string[]): string[] {
  const kept = tokens.filter((t) => !FILLER_QUERY_WORDS.has(t));
  return kept.length > 0 ? kept : [...tokens];
}

export function isSpaceOrNumericQuery(rawQuery: string, ids: ExtractedIdentifiers): boolean {
  if (STANDALONE_NUMERIC_RE.test(rawQuery.trim())) return true;
  if (ids.spaceCodes.length === 0) return false;
  const residual = tokenizeAll(normalizeCatalogText(ids.strippedFromUrls)).filter((token) => {
    if (STOPWORDS.has(token) || FILLER_QUERY_WORDS.has(token)) return false;
    if (STANDALONE_NUMERIC_RE.test(token)) return false;
    return !ids.spaceCodes.some((code) => code.startsWith(token));
  });
  return residual.length === 0;
}
