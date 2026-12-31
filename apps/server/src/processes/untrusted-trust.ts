import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import type { StepContext, StepRiskProvenance } from "./motor";

const { knowledgePages, processArtifacts } = schema;

const MAX_SOURCES = 20;
const MAX_SOURCE_CHARS = 200;
const MAX_SCAN_DEPTH = 64;
const MAX_SCAN_NODES = 50_000;

export const wikiTrustColumns = {
  id: knowledgePages.id,
  untrusted: knowledgePages.untrusted,
  untrustedReason: knowledgePages.untrustedReason,
};

const uniqueSources = (sources: readonly string[]) => [
  ...new Set(sources.map((source) => source.slice(0, MAX_SOURCE_CHARS))),
];

export async function untrustedArtifactIds(
  db: Db,
  workspaceId: string,
  kind: "wiki_page" | "base_row",
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await db
    .selectDistinct({ artifactId: processArtifacts.artifactId })
    .from(processArtifacts)
    .where(
      and(
        eq(processArtifacts.workspaceId, workspaceId),
        eq(processArtifacts.artifactKind, kind),
        inArray(processArtifacts.artifactId, [...new Set(ids)]),
        eq(processArtifacts.untrusted, true),
      ),
    );
  return new Set(found.map((a) => a.artifactId));
}

export async function wikiPageUntrustedSources(
  db: Db,
  workspaceId: string,
  pages: readonly { id: string; slug: string; untrusted?: boolean; untrustedReason?: string | null }[],
): Promise<string[]> {
  const marked = await untrustedArtifactIds(
    db,
    workspaceId,
    "wiki_page",
    pages.map((p) => p.id),
  );
  return uniqueSources(
    pages
      .filter((p) => p.untrusted === true || marked.has(p.id))
      .map((p) => (p.untrustedReason ? `wiki ${p.slug}: ${p.untrustedReason}` : `wiki ${p.slug}`)),
  );
}

export async function baseRowUntrustedSources(
  db: Db,
  workspaceId: string,
  baseLabel: string,
  rows: readonly { id: string; untrusted?: boolean }[],
): Promise<string[]> {
  const marked = await untrustedArtifactIds(
    db,
    workspaceId,
    "base_row",
    rows.map((r) => r.id),
  );
  return uniqueSources(
    rows
      .filter((r) => r.untrusted === true || marked.has(r.id))
      .map((r) => `base ${baseLabel.slice(0, 100)} row ${r.id}`),
  );
}

function markerSource(node: Record<string, unknown>, path: string): string | null {
  for (const reason of [node.untrustedReason, node.untrusted]) {
    if (typeof reason === "string" && reason.trim()) return reason.trim();
  }
  return node.untrusted === true || node.untrustedSource === true ? `untrusted_input:${path}` : null;
}

function untrustedMarkers(roots: Record<string, unknown>): string[] {
  const sources: string[] = [];
  const seen = new WeakSet<object>();
  const queue = Object.entries(roots).map(([path, value]) => ({ path, value, depth: 0 }));
  let nodes = 0;
  for (const { path, value, depth } of queue) {
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    nodes++;
    if (nodes > MAX_SCAN_NODES || depth > MAX_SCAN_DEPTH) {
      sources.push("untrusted_input:scan_limit");
      break;
    }
    const source = Array.isArray(value) ? null : markerSource(value as Record<string, unknown>, path);
    if (source) sources.push(source);
    if (sources.length >= MAX_SOURCES) break;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === "object" && child !== null)
        queue.push({ path: `${path}.${key}`.slice(0, MAX_SOURCE_CHARS), value: child, depth: depth + 1 });
    }
  }
  return sources;
}

export async function detectUntrustedStepInputs(
  db: Db,
  stepCtx: Pick<StepContext, "workspaceId" | "runId" | "input" | "steps">,
): Promise<string[]> {
  const artifacts = await db
    .select({ artifactKind: processArtifacts.artifactKind, artifactId: processArtifacts.artifactId })
    .from(processArtifacts)
    .where(
      and(
        eq(processArtifacts.workspaceId, stepCtx.workspaceId),
        eq(processArtifacts.processRunId, stepCtx.runId),
        eq(processArtifacts.untrusted, true),
      ),
    )
    .limit(MAX_SOURCES);
  return uniqueSources([
    ...artifacts.map((a) => `artifact ${a.artifactKind}:${a.artifactId}`),
    ...untrustedMarkers({ input: stepCtx.input, steps: stepCtx.steps }),
  ]);
}

export function raiseUntrustedSources(
  sources: readonly string[],
  markExternal: (source: string) => void,
): boolean {
  for (const source of sources) markExternal(source);
  return sources.length > 0;
}

export async function flagUntrustedWiki(
  db: Db,
  workspaceId: string,
  pages: readonly { id: string; slug: string; untrusted?: boolean; untrustedReason?: string | null }[],
  markExternal: (source: string) => void,
): Promise<boolean> {
  return raiseUntrustedSources(await wikiPageUntrustedSources(db, workspaceId, pages), markExternal);
}

export async function flagUntrustedBase(
  db: Db,
  workspaceId: string,
  baseLabel: string,
  rows: readonly { id: string; untrusted?: boolean }[],
  markExternal: (source: string) => void,
): Promise<boolean> {
  return raiseUntrustedSources(await baseRowUntrustedSources(db, workspaceId, baseLabel, rows), markExternal);
}

export async function flagUntrustedStepInputs(
  db: Db,
  stepCtx: Pick<StepContext, "workspaceId" | "runId" | "input" | "steps">,
  markExternal: (source: string) => void,
): Promise<boolean> {
  return raiseUntrustedSources(await detectUntrustedStepInputs(db, stepCtx), markExternal);
}

export async function untrustedStepRisk(
  db: Db,
  stepCtx: Pick<StepContext, "workspaceId" | "runId" | "input" | "steps">,
): Promise<StepRiskProvenance | undefined> {
  const sources = await detectUntrustedStepInputs(db, stepCtx);
  return sources.length > 0 ? { readExternal: true, readPrivate: true, sources } : undefined;
}
