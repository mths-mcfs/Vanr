import { can, type DecisionItem } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import type { ApprovalRow } from "../control";
import { badRequest, HttpError } from "../http";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import type { DecisionRow } from "./projectors";
import { visibleSql } from "./query";
import { type DecisionPorts, isDeskEffectApproval, type ResolveInput, resolveDecision } from "./service";

const { agents, approvals, decisionItems } = schema;

const MAX_BATCH_ITEMS = 50;

export interface BatchResolveItemInput {
  id: string;
  updatedAt: string;
}

export interface BatchResolveInput {
  items: BatchResolveItemInput[];
  outcome: ResolveInput["outcome"];
  choice: string;
  note?: string | null;
}

export interface BatchResolveFailure {
  id: string;
  code: string;
  message: string;
}

export interface BatchResolveResult {
  resolved: DecisionItem[];
  failed: BatchResolveFailure[];
}

type BatchAnswer = Pick<ResolveInput, "choice" | "outcome">;

const refused = (code: string, message: string) => new HttpError(400, code, message);

const usesBrowser = (tool: unknown) => typeof tool === "string" && tool.startsWith("browser_");

function needsPersonalBrowser(row: DecisionRow, approval: ApprovalRow | null): boolean {
  const { browserIntervention, profileId, tool } = row.payload;
  return (
    row.subjectKind === "browser_intervention" ||
    Boolean(browserIntervention) ||
    (typeof profileId === "string" && profileId.trim() !== "") ||
    usesBrowser(tool) ||
    usesBrowser(approval?.tool)
  );
}

function forbidsBulkRetry(payload: DecisionRow["payload"]): boolean {
  const group = payload.incidentGroup as DecisionRow["payload"] | null | undefined;
  return [payload, group].some(
    (source) => source?.errorCode === "process.effect_unknown" || source?.bulkRetryAllowed === false,
  );
}

const hasPayloadHash = (payload: DecisionRow["payload"]) =>
  typeof payload.payloadHash === "string" && payload.payloadHash.trim() !== "";

const needsSeenHash = (row: DecisionRow, approval: ApprovalRow | null) =>
  isDeskEffectApproval(row) ||
  hasPayloadHash(row.payload) ||
  (row.kind === "action_approval" && Boolean(approval?.payloadHash));

function assertBatchEligible(row: DecisionRow, approval: ApprovalRow | null, answer: BatchAnswer) {
  const effect = row.kind === "action_approval" ? (approval?.effect ?? row.effect) : row.effect;
  if (effect === "K3") throw refused("batch.k3_forbidden", "K3 decisions are resolved one at a time");
  if (needsPersonalBrowser(row, approval))
    throw refused(
      "batch.browser_intervention_forbidden",
      "Browser interventions need a person and are resolved one at a time",
    );
  if (answer.outcome !== "resolved") return;
  if (forbidsBulkRetry(row.payload))
    throw refused(
      "batch.effect_unknown_forbidden",
      "The external effect is unknown; inspect each item before deciding",
    );
  if (answer.choice === "approve" && needsSeenHash(row, approval))
    throw refused("batch.approval_hash_required", "Review what would run and approve each item on its own");
}

const isStepCheck = (row: DecisionRow) =>
  row.subjectKind === "process_step" && (row.kind === "knowledge_gap" || row.kind === "cross_sector_debate");

function homogeneityKey(row: DecisionRow, outcome: BatchAnswer["outcome"], anySector: boolean): string {
  const { options, allowFreeText } = row.payload;
  const restricted =
    outcome === "resolved" &&
    row.kind === "process_ask" &&
    Array.isArray(options) &&
    options.length > 0 &&
    allowFreeText !== true;
  const stepCheck = isStepCheck(row);
  const deskEffect = isDeskEffectApproval(row);
  const effectiveOptions =
    outcome !== "resolved"
      ? null
      : stepCheck || deskEffect
        ? ["approve", "reject"]
        : restricted
          ? [...new Set(options.map((option) => String(option).trim()))].sort()
          : null;
  return JSON.stringify([
    row.kind,
    anySector ? null : row.sectorId,
    row.subjectKind === "process_failure_group",
    stepCheck,
    deskEffect,
    effectiveOptions,
  ]);
}

export async function batchResolveDecisions(
  deps: AppDeps,
  ports: DecisionPorts,
  me: WorkspaceMember,
  input: BatchResolveInput,
): Promise<BatchResolveResult> {
  if (input.items.length === 0 || input.items.length > MAX_BATCH_ITEMS)
    throw badRequest(`Send 1 to ${MAX_BATCH_ITEMS} items`, { field: "items" });
  const items = input.items.toSorted((a, b) => (a.id < b.id ? -1 : 1));
  const ids = items.map((item) => item.id);
  if (new Set(ids).size !== ids.length)
    throw refused("batch.duplicate_items", "Each item appears once in a batch");
  const answer: BatchAnswer = {
    outcome: input.outcome,
    choice: input.outcome === "dismissed" ? "dismiss" : input.choice.trim(),
  };
  const visible = await deps.db
    .select({ row: decisionItems, approval: approvals })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(agents, eq(agents.id, approvals.agentId))
    .where(and(eq(decisionItems.workspaceId, me.workspaceId), inArray(decisionItems.id, ids), visibleSql(me)))
    .orderBy(decisionItems.id);
  const anySector = can(me.role, "configure");
  const keyOf = (row: DecisionRow) => homogeneityKey(row, answer.outcome, anySector);
  const batchKey = visible[0] && keyOf(visible[0].row);
  const assertHomogeneous = (row: DecisionRow) => {
    if (keyOf(row) !== batchKey)
      throw refused("batch.heterogeneous", "A batch takes items of the same kind, sector and options");
  };
  for (const { row } of visible) assertHomogeneous(row);
  for (const { row, approval } of visible) assertBatchEligible(row, approval, answer);

  const visibleIds = new Set(visible.map(({ row }) => row.id));
  const resolved: DecisionItem[] = [];
  const failed: BatchResolveFailure[] = [];
  for (const { id, updatedAt } of items) {
    if (!visibleIds.has(id)) {
      failed.push({ id, code: "not_found", message: "Decision not found" });
      continue;
    }
    try {
      const item = await resolveDecision(deps, ports, me, id, {
        ...answer,
        note: input.note ?? null,
        expectedUpdatedAt: updatedAt,
        assertLocked: (row, approval) => {
          assertHomogeneous(row);
          assertBatchEligible(row, approval, answer);
        },
      });
      resolved.push(item);
      await decisionChanged(deps, me.workspaceId, { decisionId: item.id, sectorId: item.sectorId }).catch(
        (err) => log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: item.id, err }),
      );
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      failed.push({ id, code: err.code === "decision.stale" ? "stale" : err.code, message: err.message });
    }
  }
  return { resolved, failed };
}
