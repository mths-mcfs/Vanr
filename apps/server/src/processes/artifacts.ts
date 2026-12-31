import type { EffectClass, ProcessArtifactKind, ProcessArtifactRef } from "@vanr/contract";
import {
  BindingResolutionError,
  type ProcessSpec,
  type ProcessStep,
  type ResolvedCustomerReturn,
  resolveCustomerReturn,
} from "@vanr/core/process-spec";
import { type Db, schema } from "@vanr/engine/db";
import { sha256Hex } from "@vanr/engine/ids";
import { and, asc, eq } from "drizzle-orm";
import type { RunRow } from "./motor-ports";

const { processArtifacts } = schema;

type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbLike = Db | DbTx;

export type ProcessArtifactRow = typeof processArtifacts.$inferSelect;

export interface ProcessDeliverableSummaryItem {
  key: string;
  kind: ProcessArtifactKind;
  title: string;
  required: boolean;
  produced: boolean;
  artifacts: ProcessArtifactRef[];
}

export interface ProcessDeliverablesSummary {
  complete: boolean;
  producedCount: number;
  requiredCount: number;
  missingRequired: string[];
  items: ProcessDeliverableSummaryItem[];
}

export type TerminalCustomerReturnResult =
  | { ok: true; value: ResolvedCustomerReturn | undefined }
  | { ok: false; errorCode: "process.binding_error"; error: string };

const MUTATION_ARTIFACT_KIND: Readonly<Record<string, ProcessArtifactKind>> = {
  wiki_page: "wiki_page",
  base_row: "base_row",
  issue: "issue",
};

const MUTATION_ID_KEYS: Readonly<Record<string, readonly string[]>> = {
  wiki_page: ["id", "pageId"],
  base_row: ["id", "rowId"],
  issue: ["id", "issueId"],
};

const EXTERNAL_ID_KEYS = ["externalId", "messageId", "id"] as const;
const MAX_ARTIFACT_ID_CHARS = 512;
const MAX_EVENT_ARTIFACTS = 50;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function cleanArtifactId(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("\0")) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ARTIFACT_ID_CHARS) return null;
  return trimmed;
}

function firstId(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    const id = cleanArtifactId(record[key]);
    if (id) return id;
  }
  return null;
}

export function deterministicArtifactId(
  workspaceId: string,
  processRunId: string,
  stepId: string,
  artifactKind: ProcessArtifactKind,
  artifactId: string,
): string {
  const hash = sha256Hex(`${workspaceId}\0${processRunId}\0${stepId}\0${artifactKind}\0${artifactId}`);
  return `part_${hash.slice(0, 32)}`;
}

export function toArtifactRef(row: ProcessArtifactRow): ProcessArtifactRef {
  return {
    id: row.id,
    artifactId: row.artifactId,
    artifactKind: row.artifactKind,
    createdAt: row.createdAt.toISOString(),
    processRunId: row.processRunId,
    sectorId: row.sectorId,
    stepId: row.stepId,
    untrusted: row.untrusted,
  };
}

export interface StepArtifactInput {
  run: Pick<RunRow, "id" | "workspaceId" | "sectorId">;
  step:
    | ProcessStep
    | {
        id: string;
        kind: string;
        config?: Record<string, unknown>;
      };
  output: Record<string, unknown> | null | undefined;
  untrusted: boolean;
  at: Date;
  decisionItemId?: string | null;
  effect?: EffectClass;
}

function extractStepArtifacts(
  input: Pick<StepArtifactInput, "step" | "output" | "decisionItemId" | "effect">,
): { artifactKind: ProcessArtifactKind; artifactId: string }[] {
  const out: { artifactKind: ProcessArtifactKind; artifactId: string }[] = [];
  const { step, output } = input;
  if (step.kind === "mutate_workspace" && isRecord(step.config) && isRecord(output)) {
    const operation = step.config.operation;
    const target = typeof step.config.target === "string" ? step.config.target : "";
    const artifactKind = MUTATION_ARTIFACT_KIND[target];
    if ((operation === "create" || operation === "update") && artifactKind) {
      const artifactId = firstId(output, MUTATION_ID_KEYS[target] ?? ["id"]);
      if (artifactId) out.push({ artifactKind, artifactId });
    }
  } else if (step.kind === "connector_action" && isRecord(step.config) && isRecord(output)) {
    const effective = input.effect ?? (typeof step.config.effect === "string" ? step.config.effect : "K2");
    if (effective !== "K0") {
      let artifactId = firstId(output, EXTERNAL_ID_KEYS);
      if (!artifactId && isRecord(output.value)) {
        artifactId = firstId(output.value, EXTERNAL_ID_KEYS);
      }
      if (!artifactId && isRecord(output.staging)) {
        const stagingId = cleanArtifactId(output.staging.stagingId);
        const runnerId = cleanArtifactId(output.staging.runnerId);
        const service = cleanArtifactId(step.config.service);
        if (stagingId) {
          artifactId = runnerId
            ? `runner:${runnerId}:${stagingId}`
            : service
              ? `${service}:${stagingId}`
              : stagingId;
        }
      }
      if (artifactId) out.push({ artifactKind: "external", artifactId });
    }
  }
  const decisionId = cleanArtifactId(input.decisionItemId);
  if (decisionId) out.push({ artifactKind: "decision", artifactId: decisionId });
  return out;
}

export async function recordStepArtifacts(tx: DbLike, input: StepArtifactInput): Promise<void> {
  const candidates = extractStepArtifacts(input);
  if (candidates.length === 0) return;
  const rows = candidates.map((candidate) => ({
    id: deterministicArtifactId(
      input.run.workspaceId,
      input.run.id,
      input.step.id,
      candidate.artifactKind,
      candidate.artifactId,
    ),
    workspaceId: input.run.workspaceId,
    processRunId: input.run.id,
    stepId: input.step.id,
    sectorId: input.run.sectorId,
    artifactKind: candidate.artifactKind,
    artifactId: candidate.artifactId,
    untrusted: input.untrusted,
    createdAt: input.at,
  }));
  await tx.insert(processArtifacts).values(rows).onConflictDoNothing();
}

export async function listRunArtifacts(
  db: DbLike,
  workspaceId: string,
  processRunId: string,
): Promise<ProcessArtifactRef[]> {
  const rows = await db
    .select()
    .from(processArtifacts)
    .where(
      and(eq(processArtifacts.workspaceId, workspaceId), eq(processArtifacts.processRunId, processRunId)),
    )
    .orderBy(asc(processArtifacts.createdAt), asc(processArtifacts.id));
  return rows.map(toArtifactRef);
}

export interface DeliverableStepMeta {
  output?: Record<string, unknown> | null;
  resolvedInput?: Record<string, unknown> | null;
  service?: string | null;
}

function matchesDeliverableDestination(
  decl: { kind: ProcessArtifactKind; destinationId?: string | null },
  artifact: ProcessArtifactRef,
  meta: DeliverableStepMeta | undefined,
): boolean {
  if (decl.destinationId == null || decl.destinationId.trim() === "") return true;
  const target = decl.destinationId.trim();
  const out = isRecord(meta?.output) ? meta.output : null;
  const inp = isRecord(meta?.resolvedInput) ? meta.resolvedInput : null;
  if (decl.kind === "base_row") {
    const outBaseId = cleanArtifactId(out?.baseId);
    const outTableId = cleanArtifactId(out?.tableId);
    if (outBaseId || outTableId) return outBaseId === target || outTableId === target;
    return cleanArtifactId(inp?.baseId) === target || cleanArtifactId(inp?.tableId) === target;
  }
  if (decl.kind === "wiki_page") {
    return (
      artifact.artifactId === target ||
      cleanArtifactId(out?.pageId) === target ||
      cleanArtifactId(out?.parentId) === target ||
      cleanArtifactId(inp?.pageId) === target
    );
  }
  if (decl.kind === "issue") {
    return (
      artifact.artifactId === target ||
      cleanArtifactId(out?.projectId) === target ||
      cleanArtifactId(inp?.projectId) === target
    );
  }
  if (decl.kind === "external") {
    return (
      cleanArtifactId(meta?.service) === target ||
      artifact.artifactId === target ||
      cleanArtifactId(out?.installationId) === target ||
      (isRecord(out?.staging) &&
        (cleanArtifactId(out.staging.runnerId) === target || cleanArtifactId(out.staging.folder) === target))
    );
  }
  if (decl.kind === "file" || decl.kind === "decision") {
    return (
      artifact.artifactId === target ||
      cleanArtifactId(out?.destinationId) === target ||
      cleanArtifactId(out?.folderId) === target
    );
  }
  return false;
}

export function summarizeDeliverables(
  spec: Pick<ProcessSpec, "deliverables">,
  artifacts: readonly ProcessArtifactRef[],
  stepDetails?: ReadonlyMap<string, DeliverableStepMeta>,
): ProcessDeliverablesSummary | undefined {
  if (!Array.isArray(spec.deliverables)) return undefined;
  const matched = new Map<string, ProcessArtifactRef[]>();
  const claimedIds = new Set<string>();
  for (const decl of spec.deliverables) {
    const exact = artifacts.filter(
      (a) =>
        !claimedIds.has(a.id) &&
        a.artifactKind === decl.kind &&
        a.stepId === decl.key &&
        matchesDeliverableDestination(decl, a, stepDetails?.get(a.stepId)),
    );
    if (exact.length > 0) {
      matched.set(decl.key, exact);
      for (const a of exact) claimedIds.add(a.id);
    }
  }
  const unmatchedDecls = spec.deliverables.filter((decl) => !matched.has(decl.key));
  const orderedFallback = [
    ...unmatchedDecls.filter((decl) => decl.required === true),
    ...unmatchedDecls.filter((decl) => decl.required !== true),
  ];
  const unclaimed = artifacts.filter((a) => !claimedIds.has(a.id));
  const adj = orderedFallback.map((decl) =>
    unclaimed
      .map((a, idx) =>
        a.artifactKind === decl.kind && matchesDeliverableDestination(decl, a, stepDetails?.get(a.stepId))
          ? idx
          : -1,
      )
      .filter((idx) => idx >= 0),
  );
  const assignedToDecl = new Array<number>(unclaimed.length).fill(-1);
  const augment = (declIdx: number, visited: Uint8Array): boolean => {
    for (const artIdx of adj[declIdx] ?? []) {
      if (visited[artIdx]) continue;
      visited[artIdx] = 1;
      const owner = assignedToDecl[artIdx] ?? -1;
      if (owner === -1 || augment(owner, visited)) {
        assignedToDecl[artIdx] = declIdx;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < orderedFallback.length; i++) {
    augment(i, new Uint8Array(unclaimed.length));
  }
  const fallbackLists = orderedFallback.map((): ProcessArtifactRef[] => []);
  for (let artIdx = 0; artIdx < unclaimed.length; artIdx++) {
    const owner = assignedToDecl[artIdx] ?? -1;
    const artifact = unclaimed[artIdx];
    if (owner >= 0 && artifact) {
      fallbackLists[owner]?.push(artifact);
      claimedIds.add(artifact.id);
    }
  }
  for (let artIdx = 0; artIdx < unclaimed.length; artIdx++) {
    const artifact = unclaimed[artIdx];
    if (!artifact || claimedIds.has(artifact.id)) continue;
    for (let declIdx = 0; declIdx < orderedFallback.length; declIdx++) {
      const decl = orderedFallback[declIdx];
      const list = fallbackLists[declIdx];
      if (
        decl &&
        list &&
        list.length > 0 &&
        artifact.artifactKind === decl.kind &&
        matchesDeliverableDestination(decl, artifact, stepDetails?.get(artifact.stepId))
      ) {
        list.push(artifact);
        claimedIds.add(artifact.id);
        break;
      }
    }
  }
  for (let i = 0; i < orderedFallback.length; i++) {
    const decl = orderedFallback[i];
    if (decl) matched.set(decl.key, fallbackLists[i] ?? []);
  }
  const items: ProcessDeliverableSummaryItem[] = spec.deliverables.map((decl) => {
    const itemArtifacts = matched.get(decl.key) ?? [];
    return {
      key: decl.key,
      kind: decl.kind,
      title: decl.title,
      required: decl.required === true,
      produced: itemArtifacts.length > 0,
      artifacts: itemArtifacts,
    };
  });
  const missingRequired = items.filter((item) => item.required && !item.produced).map((item) => item.key);
  return {
    complete: missingRequired.length === 0,
    producedCount: items.filter((item) => item.produced).length,
    requiredCount: items.filter((item) => item.required).length,
    missingRequired,
    items,
  };
}

function hasNulChar(value: ResolvedCustomerReturn): boolean {
  if (value.kind === "none") return value.reason?.includes("\0") === true;
  if (value.kind === "reply") return value.text.includes("\0");
  return value.reason.includes("\0") || value.summary?.includes("\0") === true;
}

export function resolveTerminalCustomerReturn(
  spec: Pick<ProcessSpec, "customerReturn">,
  run: Pick<RunRow, "input">,
  outputs: Record<string, Record<string, unknown>>,
): TerminalCustomerReturnResult {
  if (spec.customerReturn === undefined) return { ok: true, value: undefined };
  try {
    const resolved = resolveCustomerReturn(spec.customerReturn, { input: run.input, steps: outputs });
    if (hasNulChar(resolved)) {
      return {
        ok: false,
        errorCode: "process.binding_error",
        error: "customerReturn resolved to text containing a NUL byte",
      };
    }
    return { ok: true, value: resolved };
  } catch (err) {
    if (err instanceof BindingResolutionError) {
      return { ok: false, errorCode: "process.binding_error", error: err.message };
    }
    throw err;
  }
}

export function runCompletedEventExtras(input: {
  artifacts: readonly ProcessArtifactRef[];
  deliverables?: ProcessDeliverablesSummary;
  customerReturn?: ResolvedCustomerReturn;
}): Record<string, unknown> {
  const { artifacts, deliverables, customerReturn } = input;
  return {
    ...(customerReturn ? { customerReturn } : {}),
    ...(artifacts.length > 0
      ? {
          artifacts: artifacts.slice(0, MAX_EVENT_ARTIFACTS),
          ...(artifacts.length > MAX_EVENT_ARTIFACTS ? { artifactsCount: artifacts.length } : {}),
        }
      : {}),
    ...(deliverables
      ? {
          deliverables: {
            complete: deliverables.complete,
            producedCount: deliverables.producedCount,
            requiredCount: deliverables.requiredCount,
            missingRequired: deliverables.missingRequired,
          },
        }
      : {}),
  };
}
