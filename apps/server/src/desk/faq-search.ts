import type * as T from "@vanr/contract";
import type { FaqSearchQuery, FaqSearchResult, FaqSnippet } from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorIsNull,
  officialSectorScope,
} from "../wiki/wiki";
import { normalizeCatalogText, tokenizeCatalogText } from "./catalog-normalize";
import {
  classifyDeskEffectSource,
  type DeskEffectSource,
  type DeskEffectSourceClassification,
} from "./effects-policy";
import { isPublishablePolicySpec } from "./faq-budget";

const { knowledgePages, sectors } = schema;

const SNIPPET_MAX_CHARS = 320;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const SCORE_EPSILON = 1e-9;

export interface FaqSearchDoc {
  id: string;
  slug: string;
  title: string;
  body: string;
  docKind: T.WikiDocKind | string;
  sectorId: string | null;
  official: boolean;
  restrictedAccess: boolean;
  policySpec?: unknown;
}

export function faqSearchSourceOf(doc: FaqSearchDoc): DeskEffectSource {
  if (doc.docKind === "policy") {
    return {
      kind: "policy_official",
      official: doc.official,
      publishable: isPublishablePolicySpec(doc.policySpec),
      restrictedAccess: doc.restrictedAccess,
      resourceId: doc.id,
    };
  }
  return {
    kind: "faq_external_official",
    docKind: doc.docKind,
    official: doc.official,
    restrictedAccess: doc.restrictedAccess,
    resourceId: doc.id,
  };
}

export function classifyFaqSearchDoc(doc: FaqSearchDoc): DeskEffectSourceClassification {
  return classifyDeskEffectSource(faqSearchSourceOf(doc));
}

export function isEligibleFaqSearchDoc(doc: FaqSearchDoc): doc is FaqSearchDoc & {
  docKind: "faq_external" | "policy";
} {
  if (!doc.official || doc.restrictedAccess) return false;
  if (doc.docKind !== "faq_external" && doc.docKind !== "policy") return false;
  if (doc.docKind === "policy" && !isPublishablePolicySpec(doc.policySpec)) return false;
  const classification = classifyFaqSearchDoc(doc);
  return classification.classification === "published" && classification.raisesFlagB === false;
}

function findTokenOffset(raw: string, tokens: readonly string[]): number {
  const tokenSet = new Set(tokens.filter(Boolean));
  if (tokenSet.size === 0) return -1;
  const wordRe = /[\p{L}\p{N}]+/gu;
  for (const match of raw.matchAll(wordRe)) {
    const word = match[0];
    const norm = normalizeCatalogText(word);
    if (!norm) continue;
    if (tokenSet.has(norm)) return match.index ?? 0;
    for (const qt of tokenSet) {
      if (qt.length >= 3 && norm.startsWith(qt)) return match.index ?? 0;
    }
  }
  return -1;
}

function buildSnippet(body: string, tokens: readonly string[]): string {
  const clean = body.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= SNIPPET_MAX_CHARS) return clean;
  const hitIdx = findTokenOffset(clean, tokens);
  const start = hitIdx > 0 ? Math.min(Math.max(0, hitIdx - 60), clean.length - SNIPPET_MAX_CHARS) : 0;
  const end = Math.min(clean.length, start + SNIPPET_MAX_CHARS);
  const slice = clean.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${slice}${suffix}`;
}

interface IndexedFaqDoc {
  doc: FaqSearchDoc & { docKind: "faq_external" | "policy" };
  titleNorm: string;
  bodyNorm: string;
  titleTokens: Set<string>;
  tf: Map<string, number>;
  docLen: number;
}

function indexDoc(doc: FaqSearchDoc & { docKind: "faq_external" | "policy" }): IndexedFaqDoc {
  const titleNorm = normalizeCatalogText(doc.title);
  const bodyNorm = normalizeCatalogText(doc.body);
  const titleTokens = new Set(tokenizeCatalogText(titleNorm));
  const allTokens = tokenizeCatalogText(`${titleNorm} ${bodyNorm}`);
  const tf = new Map<string, number>();
  for (const token of allTokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return {
    doc,
    titleNorm,
    bodyNorm,
    titleTokens,
    tf,
    docLen: allTokens.length,
  };
}

function toSnippet(
  doc: FaqSearchDoc & { docKind: "faq_external" | "policy" },
  tokens: readonly string[],
): FaqSnippet {
  return {
    id: doc.id,
    title: doc.title.trim(),
    snippet: buildSnippet(doc.body, tokens),
    docKind: doc.docKind,
    sectorId: doc.sectorId,
  };
}

export function searchFaqDocuments(docs: readonly FaqSearchDoc[], query: FaqSearchQuery): FaqSearchResult {
  const eligible = docs.filter(isEligibleFaqSearchDoc);
  const normQuery = normalizeCatalogText(query.query);
  if (!normQuery || eligible.length === 0) {
    return { status: "not_found", items: [], totalMatches: 0 };
  }
  const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 5)), 10);
  const tokens = [...new Set(tokenizeCatalogText(normQuery))];
  const indexed = eligible.map(indexDoc);

  const exactTitleHits = indexed.filter((entry) => entry.titleNorm === normQuery);
  if (exactTitleHits.length === 1) {
    const only = exactTitleHits[0] as IndexedFaqDoc;
    return { status: "exact", items: [toSnippet(only.doc, tokens)], totalMatches: 1 };
  }

  if (tokens.length === 0) {
    return { status: "not_found", items: [], totalMatches: 0 };
  }

  const totalDocs = indexed.length;
  const avgdl = indexed.reduce((sum, entry) => sum + entry.docLen, 0) / totalDocs || 1;
  const df = new Map<string, number>();
  for (const qt of tokens) {
    let count = 0;
    for (const entry of indexed) {
      if (entry.tf.has(qt)) count++;
      else if (qt.length >= 3) {
        for (const dt of entry.tf.keys()) {
          if (dt.startsWith(qt)) {
            count++;
            break;
          }
        }
      }
    }
    df.set(qt, count);
  }

  const ranked: { entry: IndexedFaqDoc; score: number; matched: number }[] = [];
  for (const entry of indexed) {
    let score = 0;
    let matched = 0;
    for (const qt of tokens) {
      const freq = entry.tf.get(qt) ?? 0;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
      if (freq > 0) {
        matched++;
        const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (entry.docLen / avgdl));
        score += idf * ((freq * (BM25_K1 + 1)) / denom);
        if (entry.titleTokens.has(qt)) score += 1.2;
      } else if (qt.length >= 3) {
        let prefixHit = false;
        for (const dt of entry.tf.keys()) {
          if (dt.startsWith(qt)) {
            prefixHit = true;
            break;
          }
        }
        if (prefixHit) {
          matched++;
          score += 0.65 * idf;
          for (const tt of entry.titleTokens) {
            if (tt.startsWith(qt)) {
              score += 0.5;
              break;
            }
          }
        }
      }
    }
    if (matched === 0) continue;
    if (tokens.length >= 2) {
      if (entry.titleNorm.includes(normQuery)) score += 2.5;
      else if (entry.bodyNorm.includes(normQuery)) score += 1.2;
    }
    score *= 0.5 + 0.5 * (matched / tokens.length);
    ranked.push({ entry, score, matched });
  }

  if (ranked.length === 0) {
    return { status: "not_found", items: [], totalMatches: 0 };
  }

  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  ranked.sort((a, b) => {
    if (Math.abs(b.score - a.score) > SCORE_EPSILON) return b.score - a.score;
    if (b.matched !== a.matched) return b.matched - a.matched;
    return (
      Number(!!a.entry.doc.sectorId) - Number(!!b.entry.doc.sectorId) ||
      cmp(a.entry.doc.slug, b.entry.doc.slug) ||
      cmp(a.entry.doc.id, b.entry.doc.id)
    );
  });

  const items = ranked.slice(0, limit).map((r) => toSnippet(r.entry.doc, tokens));
  if (ranked.length > limit) {
    return { status: "truncated", items, totalMatches: ranked.length };
  }
  return { status: "matches", items, totalMatches: ranked.length };
}

export async function loadOfficialFaqSearchDocs(
  db: Pick<Db, "select">,
  input: { workspaceId: string; sectorId: string | null },
): Promise<FaqSearchDoc[] | null> {
  if (input.sectorId) {
    const [sector] = await db
      .select({ id: sectors.id })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, input.workspaceId), eq(sectors.id, input.sectorId)))
      .limit(1);
    if (!sector) return null;
  }

  const rows = await db
    .select({
      id: knowledgePages.id,
      slug: knowledgePages.slug,
      title: officialColumns.title,
      body: officialColumns.body,
      docKind: officialColumns.docKind,
      sectorId: officialColumns.sectorId,
      policySpec: officialColumns.policySpec,
    })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(
      and(
        eq(knowledgePages.workspaceId, input.workspaceId),
        isNull(knowledgePages.deletedAt),
        isNull(knowledgePages.access),
        hasActiveOfficialSql(),
        or(
          officialDocKindIs("faq_external"),
          and(officialDocKindIs("policy"), sql`${officialColumns.policySpec}->'publishable' = 'true'::jsonb`),
        ),
        input.sectorId ? officialSectorScope(input.sectorId) : officialSectorIsNull(),
      ),
    );

  const docs: FaqSearchDoc[] = [];
  for (const row of rows) {
    if (typeof row.title !== "string" || typeof row.body !== "string") continue;
    docs.push({
      id: row.id,
      slug: row.slug,
      title: row.title,
      body: row.body,
      docKind: row.docKind,
      sectorId: row.sectorId,
      official: true,
      restrictedAccess: false,
      policySpec: row.policySpec,
    });
  }
  return docs;
}

export async function searchDeskFaq(
  deps: { db: Pick<Db, "select"> },
  input: { workspaceId: string; sectorId: string | null },
  query: FaqSearchQuery,
  signal: AbortSignal,
): Promise<FaqSearchResult> {
  try {
    signal.throwIfAborted();
    const docs = await loadOfficialFaqSearchDocs(deps.db, input);
    signal.throwIfAborted();
    if (docs === null) {
      return { status: "unavailable", items: [], reason: "sector_not_found" };
    }
    return searchFaqDocuments(docs, query);
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
    return { status: "unavailable", items: [], reason: "lookup_failed" };
  }
}
