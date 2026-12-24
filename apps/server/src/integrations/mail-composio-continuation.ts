// Shared Composio polling continuation planner consumed by both routine email triggers and Desk email bridges.
import type { ComposioCursor, ComposioCursorMeta, ComposioPollBatch } from "./mail-composio-wire";

export const EMPTY_BATCH_FIELDS = {
  historyId: null,
  historyStartId: null,
  historyPageToken: null,
  historyPageOffset: 0,
  historyTargetId: null,
  historyPendingTargetId: null,
  historyDrainOnly: false,
  listPageToken: null,
  listPageOffset: 0,
  listMaxHistoryId: null,
  listPendingTargetId: null,
  snapshotWatermarkMs: null,
  snapshotSeenAtWatermark: [] as string[],
  recentDeliveredIds: [] as string[],
  deltaLink: null,
  deltaPendingLink: null,
  deltaNextLink: null,
  deltaPageOffset: 0,
  deltaSnapshotWatermarkMs: null,
};

const { historyId: _hi, deltaLink: _dl, ...EMPTY_CONTINUATION_META_OBJ } = EMPTY_BATCH_FIELDS;
export const EMPTY_CONTINUATION_META: ComposioCursorMeta = EMPTY_CONTINUATION_META_OBJ;

const holdOf = (existing: ComposioCursor | null): ComposioCursorMeta =>
  existing
    ? {
        historyId: existing.historyId ?? null,
        historyStartId: existing.historyStartId ?? null,
        historyPageToken: existing.historyPageToken ?? null,
        historyPageOffset: existing.historyPageOffset ?? 0,
        historyTargetId: existing.historyTargetId ?? null,
        historyPendingTargetId: existing.historyPendingTargetId ?? null,
        historyDrainOnly: Boolean(existing.historyDrainOnly),
        listPageToken: existing.listPageToken ?? null,
        listPageOffset: existing.listPageOffset ?? 0,
        listMaxHistoryId: existing.listMaxHistoryId ?? null,
        listPendingTargetId: existing.listPendingTargetId ?? null,
        snapshotWatermarkMs: existing.snapshotWatermarkMs ?? null,
        snapshotSeenAtWatermark: existing.snapshotSeenAtWatermark ?? [],
        recentDeliveredIds: existing.recentDeliveredIds ?? [],
        deltaLink: existing.deltaLink ?? null,
        deltaPendingLink: existing.deltaPendingLink ?? null,
        deltaNextLink: existing.deltaNextLink ?? null,
        deltaPageOffset: existing.deltaPageOffset ?? 0,
        deltaSnapshotWatermarkMs: existing.deltaSnapshotWatermarkMs ?? null,
      }
    : { ...EMPTY_BATCH_FIELDS };

const frozenOf = (
  wm: number | null | undefined,
  seen: string[] | undefined,
  existing: ComposioCursor | null,
  existingWm: number | null | undefined,
) =>
  existingWm != null
    ? { wm: existingWm, seen: existing?.snapshotSeenAtWatermark ?? seen ?? [] }
    : wm != null
      ? { wm, seen: seen ?? [] }
      : { wm: existing?.watermarkMs ?? 0, seen: existing?.seenAtWatermark ?? [] };

const isGraphCursor = (c: ComposioCursor | null, b: ComposioPollBatch) =>
  Boolean(
    c?.deltaLink ||
      c?.deltaPendingLink ||
      c?.deltaNextLink ||
      (c?.deltaPageOffset ?? 0) > 0 ||
      c?.deltaSnapshotWatermarkMs != null ||
      b.deltaLink ||
      b.deltaPendingLink ||
      b.deltaNextLink ||
      b.deltaPageOffset > 0 ||
      b.deltaSnapshotWatermarkMs !== null,
  );

function planPartialContinuation(
  existing: ComposioCursor | null,
  batchResult: ComposioPollBatch,
  holdContinuation: ComposioCursorMeta,
): ComposioCursorMeta {
  if (isGraphCursor(existing, batchResult)) {
    const hasNext = batchResult.deltaNextLink !== null || batchResult.deltaPageOffset > 0;
    const deferredLink =
      batchResult.deltaPendingLink ??
      (!hasNext && batchResult.deltaLink && batchResult.deltaLink !== existing?.deltaLink
        ? batchResult.deltaLink
        : null);
    const snap = frozenOf(
      batchResult.deltaSnapshotWatermarkMs,
      batchResult.snapshotSeenAtWatermark,
      existing,
      existing?.deltaSnapshotWatermarkMs,
    );
    if (deferredLink) {
      return {
        ...EMPTY_BATCH_FIELDS,
        deltaLink: existing?.deltaLink ?? null,
        deltaPendingLink: deferredLink,
        deltaSnapshotWatermarkMs: snap.wm,
        snapshotSeenAtWatermark: snap.seen,
      };
    }
    return hasNext
      ? {
          ...EMPTY_BATCH_FIELDS,
          deltaLink: existing?.deltaLink ?? null,
          deltaNextLink: batchResult.deltaNextLink,
          deltaPageOffset: batchResult.deltaPageOffset,
          deltaSnapshotWatermarkMs: snap.wm,
          snapshotSeenAtWatermark: snap.seen,
        }
      : {
          ...holdContinuation,
          deltaLink: existing?.deltaLink ?? null,
          deltaSnapshotWatermarkMs: snap.wm,
          snapshotSeenAtWatermark: snap.seen,
        };
  }
  const hasHist = batchResult.historyStartId !== null || batchResult.historyPageOffset > 0;
  const hasList = batchResult.listPageToken !== null || batchResult.listPageOffset > 0;
  const snap = frozenOf(
    batchResult.snapshotWatermarkMs,
    batchResult.snapshotSeenAtWatermark,
    existing,
    existing?.snapshotWatermarkMs,
  );
  const recentDeliveredIds =
    batchResult.recentDeliveredIds.length > 0
      ? batchResult.recentDeliveredIds
      : (existing?.recentDeliveredIds ?? []);
  const gmailSnap = {
    snapshotWatermarkMs: snap.wm,
    snapshotSeenAtWatermark: snap.seen,
    recentDeliveredIds,
  };
  if (batchResult.historyDrainOnly) {
    return {
      ...EMPTY_BATCH_FIELDS,
      historyId: null,
      historyDrainOnly: true,
      ...gmailSnap,
    };
  }
  if (batchResult.listPendingTargetId) {
    return {
      ...EMPTY_BATCH_FIELDS,
      historyId: null,
      listPendingTargetId: batchResult.listPendingTargetId,
      ...gmailSnap,
    };
  }
  const deferredTarget =
    batchResult.historyPendingTargetId ??
    (!hasHist &&
    !hasList &&
    !batchResult.listMaxHistoryId &&
    batchResult.historyId &&
    (batchResult.gmailMode === "list" || batchResult.historyId !== existing?.historyId)
      ? batchResult.historyId
      : null);
  if (deferredTarget) {
    if (batchResult.gmailMode === "list") {
      return {
        ...EMPTY_BATCH_FIELDS,
        historyId: null,
        listPendingTargetId: deferredTarget,
        ...gmailSnap,
      };
    }
    return {
      ...EMPTY_BATCH_FIELDS,
      historyId: existing?.historyId ?? null,
      historyPendingTargetId: deferredTarget,
      ...gmailSnap,
    };
  }
  if (hasHist) {
    return {
      ...EMPTY_BATCH_FIELDS,
      historyId: existing?.historyId ?? null,
      historyStartId: batchResult.historyStartId,
      historyPageToken: batchResult.historyPageToken,
      historyPageOffset: batchResult.historyPageOffset,
      historyTargetId: batchResult.historyTargetId,
      ...gmailSnap,
    };
  }
  if (hasList || batchResult.listMaxHistoryId !== null) {
    return {
      ...EMPTY_BATCH_FIELDS,
      historyId: null,
      listPageToken: batchResult.listPageToken,
      listPageOffset: batchResult.listPageOffset,
      listMaxHistoryId: batchResult.listMaxHistoryId,
      ...gmailSnap,
    };
  }
  return {
    ...holdContinuation,
    historyId: existing?.historyId ?? null,
    historyDrainOnly: false,
    ...gmailSnap,
  };
}

export interface ComposioContinuationPlan {
  hasFailures: boolean;
  baselineMeta: ComposioCursorMeta;
  holdContinuation: ComposioCursorMeta;
  continuationMeta: ComposioCursorMeta;
  partialContinuation: ComposioCursorMeta;
  metaFor(opts: {
    hasPendingFailures: boolean;
    hasPendingCarry: boolean;
    isFinalStep: boolean;
    pendingIds: string[];
  }): ComposioCursorMeta;
}

/**
 * Computes consistent cursor continuation metadata across routine triggers and Desk bridges so deferred
 * items never lose terminal checkpoints (`deltaPendingLink` / `historyPendingTargetId` / `listPendingTargetId`)
 * or frozen snapshots.
 */
export function planComposioContinuation(
  existing: ComposioCursor | null,
  batchResult: ComposioPollBatch,
): ComposioContinuationPlan {
  const hasFailures = batchResult.failedIds.length > 0;
  const holdContinuation = holdOf(existing);
  const baselineMeta: ComposioCursorMeta = {
    historyId: hasFailures || batchResult.truncated ? null : batchResult.historyId,
    deltaLink: hasFailures || batchResult.truncated ? null : batchResult.deltaLink,
    ...EMPTY_CONTINUATION_META,
    recentDeliveredIds: batchResult.recentDeliveredIds,
    ...(hasFailures ? { ignoredIds: batchResult.failedIds } : {}),
  };
  const {
    items: _i,
    failedIds: _f,
    overflowIds: _o,
    truncated: _t,
    gmailMode: _gm,
    ...batchMeta
  } = batchResult;
  const partialContinuation = planPartialContinuation(existing, batchResult, holdContinuation);
  const continuationMeta: ComposioCursorMeta = hasFailures
    ? partialContinuation
    : batchResult.historyDrainOnly
      ? {
          ...batchMeta,
          historyDrainOnly: false,
        }
      : batchMeta;
  return {
    hasFailures,
    baselineMeta,
    holdContinuation,
    continuationMeta,
    partialContinuation,
    metaFor({ hasPendingFailures, hasPendingCarry, isFinalStep, pendingIds }) {
      const base =
        hasPendingFailures || hasPendingCarry || !isFinalStep ? partialContinuation : continuationMeta;
      if (!pendingIds.length || !base.recentDeliveredIds?.length) return { pendingIds, ...base };
      const pendingSet = new Set(pendingIds);
      const prevRecentSet = new Set(existing?.recentDeliveredIds ?? []);
      return {
        pendingIds,
        ...base,
        recentDeliveredIds: base.recentDeliveredIds.filter(
          (id) => prevRecentSet.has(id) || !pendingSet.has(id),
        ),
      };
    },
  };
}
