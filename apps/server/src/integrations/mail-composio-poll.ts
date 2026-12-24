// Bounded incremental folder polling state machine for Composio Gmail and Microsoft Graph mailboxes,
// plus shared continuation planning consumed by both routine email triggers and Desk email bridges.
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { MailAccountRow } from "./mail";
import {
  type ComposioSummary,
  gmailHistory,
  gmailList,
  gmailProfile,
  graphList,
  graphSummaryOf,
  readGmailMetadata,
  readGraphMetadata,
  resolveGmailFolder,
  resolveGraphFolder,
} from "./mail-composio-mappers";
import {
  assertValidGraphLink,
  type ComposioCursor,
  type ComposioCursorMeta,
  type ComposioPollBatch,
  callProxy,
  composioAuth,
  GMAIL,
  GRAPH,
  GRAPH_METADATA_SELECT,
  isNewAfterCursor,
  isNewerHistoryId,
  isProviderNotFoundError,
  MAX_PENDING_IDS,
  MAX_POLL_ITEMS,
  MAX_POLL_PAGES,
  OPERATION_TIMEOUT_MS,
  PAGE_SIZE,
} from "./mail-composio-wire";

const EMPTY_BATCH_FIELDS = {
  historyId: null,
  historyStartId: null,
  historyPageToken: null,
  historyPageOffset: 0,
  historyTargetId: null,
  historyPendingTargetId: null,
  listPageToken: null,
  listPageOffset: 0,
  listMaxHistoryId: null,
  listPendingTargetId: null,
  snapshotWatermarkMs: null,
  snapshotSeenAtWatermark: [] as string[],
  deltaLink: null,
  deltaPendingLink: null,
  deltaNextLink: null,
  deltaPageOffset: 0,
  deltaSnapshotWatermarkMs: null,
};

const { historyId: _hi, deltaLink: _dl, ...EMPTY_CONTINUATION_META_OBJ } = EMPTY_BATCH_FIELDS;
export const EMPTY_CONTINUATION_META: ComposioCursorMeta = EMPTY_CONTINUATION_META_OBJ;

const shouldPauseBeforePage = (count: number, page: number, startOffset: number) =>
  count > 0 && count + PAGE_SIZE > MAX_PENDING_IDS && !(page === 0 && startOffset > 0);

const holdOf = (existing: ComposioCursor | null): ComposioCursorMeta =>
  existing
    ? {
        historyId: existing.historyId ?? null,
        historyStartId: existing.historyStartId ?? null,
        historyPageToken: existing.historyPageToken ?? null,
        historyPageOffset: existing.historyPageOffset ?? 0,
        historyTargetId: existing.historyTargetId ?? null,
        historyPendingTargetId: existing.historyPendingTargetId ?? null,
        listPageToken: existing.listPageToken ?? null,
        listPageOffset: existing.listPageOffset ?? 0,
        listMaxHistoryId: existing.listMaxHistoryId ?? null,
        listPendingTargetId: existing.listPendingTargetId ?? null,
        snapshotWatermarkMs: existing.snapshotWatermarkMs ?? null,
        snapshotSeenAtWatermark: existing.snapshotSeenAtWatermark ?? [],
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
) => ({
  wm: wm ?? existing?.watermarkMs ?? 0,
  seen:
    wm !== null && wm !== undefined
      ? (seen ?? [])
      : (existing?.snapshotSeenAtWatermark ?? existing?.seenAtWatermark ?? []),
});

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
      batchResult.deltaSnapshotWatermarkMs ?? existing?.deltaSnapshotWatermarkMs,
      batchResult.deltaSnapshotWatermarkMs !== null ? batchResult.snapshotSeenAtWatermark : undefined,
      existing,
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
          deltaLink: batchResult.deltaLink,
          deltaNextLink: batchResult.deltaNextLink,
          deltaPageOffset: batchResult.deltaPageOffset,
          deltaSnapshotWatermarkMs: snap.wm,
          snapshotSeenAtWatermark: snap.seen,
        }
      : holdContinuation;
  }
  const hasHist = batchResult.historyStartId !== null || batchResult.historyPageOffset > 0;
  const hasList = batchResult.listPageToken !== null || batchResult.listPageOffset > 0;
  const snap = frozenOf(
    batchResult.snapshotWatermarkMs ?? existing?.snapshotWatermarkMs,
    batchResult.snapshotWatermarkMs !== null ? batchResult.snapshotSeenAtWatermark : undefined,
    existing,
  );
  const gmailSnap = { snapshotWatermarkMs: snap.wm, snapshotSeenAtWatermark: snap.seen };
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
    batchResult.historyId !== existing?.historyId
      ? batchResult.historyId
      : null);
  if (deferredTarget) {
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
  return holdContinuation;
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
 * items never lose terminal checkpoints (`deltaPendingLink` / `historyPendingTargetId`) or frozen snapshots.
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
    ...(hasFailures ? { ignoredIds: batchResult.failedIds } : {}),
  };
  const { items: _i, failedIds: _f, overflowIds: _o, truncated: _t, ...batchMeta } = batchResult;
  const continuationMeta: ComposioCursorMeta = hasFailures ? holdContinuation : batchMeta;
  const partialContinuation = hasFailures
    ? holdContinuation
    : planPartialContinuation(existing, batchResult, holdContinuation);
  return {
    hasFailures,
    baselineMeta,
    holdContinuation,
    continuationMeta,
    partialContinuation,
    metaFor({ hasPendingFailures, hasPendingCarry, isFinalStep, pendingIds }) {
      return {
        pendingIds,
        ...(hasPendingFailures || !isFinalStep
          ? holdContinuation
          : hasPendingCarry
            ? partialContinuation
            : continuationMeta),
      };
    },
  };
}

/**
 * Bounded, metadata-first incremental folder poll for both Gmail and Microsoft Graph.
 * Isolates transient per-message metadata failures into `failedIds`, discards provider 404s terminally,
 * and preserves pagination offsets, frozen snapshot watermarks, and terminal checkpoint links.
 */
export async function pollComposioFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  opts: { maxItems?: number; maxPages?: number } = {},
): Promise<ComposioPollBatch> {
  const auth = composioAuth(deps, account);
  const signal = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  const maxItems = Math.min(MAX_POLL_ITEMS, Math.max(1, opts.maxItems ?? MAX_POLL_ITEMS));
  const maxPages = Math.min(MAX_POLL_PAGES, Math.max(1, opts.maxPages ?? MAX_POLL_PAGES));
  if (auth.provider === "gmail") {
    return pollGmailFolder(deps, account, folder, cursor, maxItems, maxPages, signal);
  }
  return pollGraphFolder(deps, account, folder, cursor, maxItems, maxPages, signal);
}

const sortSummaries = (items: ComposioSummary[]) => {
  items.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
};

const uniqueById = <T extends { id: string }>(rows: readonly T[]): T[] => [
  ...new Map(rows.map((r) => [r.id, r])).values(),
];

const frozenSnapshotOf = (cursor: ComposioCursor | null, active: boolean) => {
  const watermarkMs = active
    ? (cursor?.snapshotWatermarkMs ?? cursor?.watermarkMs ?? 0)
    : (cursor?.watermarkMs ?? 0);
  const seenAtWatermark = active
    ? (cursor?.snapshotSeenAtWatermark ??
      (watermarkMs === (cursor?.watermarkMs ?? 0) ? (cursor?.seenAtWatermark ?? []) : []))
    : (cursor?.seenAtWatermark ?? []);
  return { watermarkMs, seenAtWatermark };
};

async function pollGmailFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  maxItems: number,
  maxPages: number,
  signal: AbortSignal,
): Promise<ComposioPollBatch> {
  const label = await resolveGmailFolder(deps, account, folder, signal);
  const ignoredSet = new Set(cursor?.ignoredIds ?? []);
  const prevPending = (cursor?.pendingIds ?? []).filter((id) => !ignoredSet.has(id));
  const ids: string[] = [...prevPending];
  const seenIds = new Set(ids);
  const consumePageIds = (rawPageIds: string[], startOffset: number) => {
    let idx = startOffset;
    while (idx < rawPageIds.length) {
      const id = rawPageIds[idx] as string;
      if (!seenIds.has(id) && !ignoredSet.has(id)) {
        if (ids.length >= MAX_PENDING_IDS) return { nextOffset: idx, exhausted: false };
        seenIds.add(id);
        ids.push(id);
      }
      idx++;
    }
    return { nextOffset: 0, exhausted: true };
  };
  const hasActiveGmailEnum = Boolean(
    cursor?.historyStartId ||
      cursor?.historyPendingTargetId ||
      cursor?.listPageToken ||
      cursor?.listMaxHistoryId ||
      cursor?.listPendingTargetId ||
      (cursor?.historyPageOffset ?? 0) > 0 ||
      (cursor?.listPageOffset ?? 0) > 0 ||
      prevPending.length > 0,
  );
  const snapshot = frozenSnapshotOf(cursor, hasActiveGmailEnum);
  const filterCursor: ComposioCursor | null = cursor
    ? { ...cursor, watermarkMs: snapshot.watermarkMs, seenAtWatermark: snapshot.seenAtWatermark }
    : null;
  let historyStartId: string | null = cursor?.historyStartId ?? null;
  let historyPageToken: string | null = cursor?.historyPageToken ?? null;
  let historyPageOffset = cursor?.historyPageOffset ?? 0;
  let historyTargetId: string | null = cursor?.historyTargetId ?? null;
  let historyPendingTargetId: string | null = cursor?.historyPendingTargetId ?? null;
  let listPageToken: string | null = cursor?.listPageToken ?? null;
  let listPageOffset = cursor?.listPageOffset ?? 0;
  let listMaxHistoryId: string | null = cursor?.listMaxHistoryId ?? null;
  let listPendingTargetId: string | null = cursor?.listPendingTargetId ?? null;
  let inFallbackList = Boolean(
    listPageToken ||
      listPageOffset > 0 ||
      listMaxHistoryId ||
      listPendingTargetId ||
      (!cursor?.historyId && !historyStartId && !historyPendingTargetId),
  );
  let historyId: string | null = inFallbackList ? null : (cursor?.historyId ?? null);
  let usedHistory = !inFallbackList;
  const shouldFetch = prevPending.length < maxItems && !historyPendingTargetId && !listPendingTargetId;
  if (shouldFetch) {
    const startId = !inFallbackList ? (cursor?.historyStartId ?? cursor?.historyId ?? null) : null;
    if (startId) {
      const beforeHistoryLen = ids.length;
      try {
        let pageToken: string | undefined = cursor?.historyStartId
          ? (cursor.historyPageToken ?? undefined)
          : undefined;
        const firstOffset = cursor?.historyStartId ? (cursor.historyPageOffset ?? 0) : 0;
        for (let page = 0; page < maxPages; page++) {
          const startOffset = page === 0 ? firstOffset : 0;
          if (shouldPauseBeforePage(ids.length, page, startOffset)) {
            usedHistory = true;
            historyStartId = startId;
            historyPageToken = pageToken ?? null;
            historyPageOffset = startOffset;
            break;
          }
          const params = new URLSearchParams({
            startHistoryId: startId,
            labelId: label.id,
            historyTypes: "messageAdded",
            maxResults: String(PAGE_SIZE),
          });
          if (pageToken) params.set("pageToken", pageToken);
          const data = await callProxy(deps, account, gmailHistory, {
            method: "GET",
            endpoint: `${GMAIL}/history?${params.toString()}`,
            signal,
          });
          usedHistory = true;
          inFallbackList = false;
          if (data.historyId && isNewerHistoryId(data.historyId, historyTargetId)) {
            historyTargetId = data.historyId;
          }
          const rawPageIds = [
            ...new Set((data.history ?? []).flatMap((e) => (e.messagesAdded ?? []).map((a) => a.message.id))),
          ];
          const step = consumePageIds(rawPageIds, startOffset);
          if (!step.exhausted) {
            historyStartId = startId;
            historyPageToken = pageToken ?? null;
            historyPageOffset = step.nextOffset;
            historyPendingTargetId = null;
            break;
          }
          historyPageOffset = 0;
          const nextToken = data.nextPageToken || undefined;
          if (!nextToken) {
            historyPendingTargetId = historyTargetId ?? historyId;
            historyStartId = null;
            historyPageToken = null;
            historyTargetId = null;
            break;
          }
          if (ids.length >= maxItems || page === maxPages - 1) {
            historyStartId = startId;
            historyPageToken = nextToken;
            historyPageOffset = 0;
            break;
          }
          pageToken = nextToken;
        }
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404 && err.code === "mail.not_found")) throw err;
        for (const rolled of ids.splice(beforeHistoryLen)) seenIds.delete(rolled);
        usedHistory = false;
        inFallbackList = true;
        historyId = null;
        historyStartId = null;
        historyPageToken = null;
        historyPageOffset = 0;
        historyTargetId = null;
        historyPendingTargetId = null;
        listPageToken = null;
        listPageOffset = 0;
        listMaxHistoryId = null;
        listPendingTargetId = null;
      }
    }
    if (!usedHistory) {
      inFallbackList = true;
      // Pin the pre-enumeration mailbox historyId before page 1 so concurrent arrivals are never skipped.
      if (!listMaxHistoryId && !listPendingTargetId) {
        const profile = await callProxy(deps, account, gmailProfile, {
          method: "GET",
          endpoint: `${GMAIL}/profile`,
          signal,
        });
        listMaxHistoryId = profile.historyId;
      }
      let pageToken: string | undefined = listPageToken ?? undefined;
      const firstOffset = listPageOffset;
      for (let page = 0; page < maxPages; page++) {
        const startOffset = page === 0 ? firstOffset : 0;
        if (shouldPauseBeforePage(ids.length, page, startOffset)) {
          listPageToken = pageToken ?? null;
          listPageOffset = startOffset;
          break;
        }
        const params = new URLSearchParams({ maxResults: String(PAGE_SIZE) });
        params.append("labelIds", label.id);
        if (snapshot.watermarkMs > 0) {
          params.set("q", `after:${Math.max(0, Math.floor(snapshot.watermarkMs / 1000) - 1)}`);
        }
        if (pageToken) params.set("pageToken", pageToken);
        const listed = await callProxy(deps, account, gmailList, {
          method: "GET",
          endpoint: `${GMAIL}/messages?${params.toString()}`,
          signal,
        });
        const rawPageIds = [...new Set((listed.messages ?? []).map((item) => item.id))];
        const step = consumePageIds(rawPageIds, startOffset);
        if (!step.exhausted) {
          listPageToken = pageToken ?? null;
          listPageOffset = step.nextOffset;
          break;
        }
        listPageOffset = 0;
        const nextToken = listed.nextPageToken || undefined;
        if (!nextToken) {
          listPageToken = null;
          listPageOffset = 0;
          listPendingTargetId = listMaxHistoryId;
          listMaxHistoryId = null;
          break;
        }
        if (ids.length >= maxItems || page === maxPages - 1) {
          listPageToken = nextToken;
          break;
        }
        pageToken = nextToken;
      }
    }
  }
  const polledIds = ids.slice(0, maxItems);
  const overflowIds = ids.slice(maxItems);
  const items: ComposioSummary[] = [];
  const failedIds: string[] = [];
  for (const id of polledIds) {
    try {
      const summary = await readGmailMetadata(deps, account, id, label.id, signal);
      if (isNewAfterCursor(summary, filterCursor, ignoredSet)) items.push(summary);
    } catch (err) {
      if (isProviderNotFoundError(err)) continue;
      failedIds.push(id);
    }
  }
  const hasRemainingPagination = Boolean(
    historyStartId || historyPageToken || historyPageOffset > 0 || listPageToken || listPageOffset > 0,
  );
  const hasPendingWork = overflowIds.length > 0 || failedIds.length > 0;
  let outSnapshotWatermarkMs: number | null = null;
  let outSnapshotSeenAtWatermark: string[] = [];
  if (!hasRemainingPagination && !hasPendingWork) {
    if (historyPendingTargetId) {
      historyId = historyPendingTargetId;
      historyPendingTargetId = null;
    } else if (listPendingTargetId) {
      historyId = listPendingTargetId;
      listPendingTargetId = null;
    }
    listMaxHistoryId = null;
  } else {
    outSnapshotWatermarkMs = snapshot.watermarkMs;
    outSnapshotSeenAtWatermark = snapshot.seenAtWatermark;
  }
  sortSummaries(items);
  return {
    ...EMPTY_BATCH_FIELDS,
    items,
    failedIds,
    overflowIds,
    truncated: hasRemainingPagination || overflowIds.length > 0,
    historyId,
    historyStartId,
    historyPageToken,
    historyPageOffset,
    historyTargetId,
    historyPendingTargetId,
    listPageToken,
    listPageOffset,
    listMaxHistoryId,
    listPendingTargetId,
    snapshotWatermarkMs: outSnapshotWatermarkMs,
    snapshotSeenAtWatermark: outSnapshotSeenAtWatermark,
  };
}

async function pollGraphFolder(
  deps: AppDeps,
  account: MailAccountRow,
  folder: string,
  cursor: ComposioCursor | null,
  maxItems: number,
  maxPages: number,
  signal: AbortSignal,
): Promise<ComposioPollBatch> {
  const target = await resolveGraphFolder(deps, account, folder, signal);
  const ignoredSet = new Set(cursor?.ignoredIds ?? []);
  const prevPending = (cursor?.pendingIds ?? []).filter((id) => !ignoredSet.has(id));
  const items: ComposioSummary[] = [];
  const seenIds = new Set<string>();
  const failedIds: string[] = [];
  const overflowIds: string[] = prevPending.slice(maxItems);
  let deltaLink: string | null = cursor?.deltaLink ?? null;
  let deltaPendingLink: string | null = cursor?.deltaPendingLink ?? null;
  let deltaNextLink: string | null = cursor?.deltaNextLink ?? null;
  let deltaPageOffset = cursor?.deltaPageOffset ?? 0;
  let terminalDeltaLink: string | null = null;
  const hasActiveGraphContinuation = Boolean(
    deltaNextLink || deltaPendingLink || deltaPageOffset > 0 || prevPending.length > 0,
  );
  const snapshotWatermarkMs = hasActiveGraphContinuation
    ? (cursor?.deltaSnapshotWatermarkMs ?? cursor?.watermarkMs ?? 0)
    : (cursor?.watermarkMs ?? 0);
  const snapshotSeenAtWatermark = hasActiveGraphContinuation
    ? (cursor?.snapshotSeenAtWatermark ??
      (snapshotWatermarkMs === (cursor?.watermarkMs ?? 0) ? (cursor?.seenAtWatermark ?? []) : []))
    : (cursor?.seenAtWatermark ?? []);
  let outDeltaSnapshotWatermarkMs: number | null = hasActiveGraphContinuation ? snapshotWatermarkMs : null;
  let outSnapshotSeenAtWatermark: string[] = hasActiveGraphContinuation ? snapshotSeenAtWatermark : [];
  const filterCursor: ComposioCursor | null = cursor
    ? { ...cursor, watermarkMs: snapshotWatermarkMs, seenAtWatermark: snapshotSeenAtWatermark }
    : null;
  let truncated = false;
  for (const id of prevPending.slice(0, maxItems)) {
    try {
      const summary = await readGraphMetadata(deps, account, id, target.id, signal);
      if (isNewAfterCursor(summary, filterCursor, ignoredSet) && !seenIds.has(summary.id)) {
        seenIds.add(summary.id);
        items.push(summary);
      }
    } catch (err) {
      if (isProviderNotFoundError(err)) continue;
      failedIds.push(id);
    }
  }
  const drainedCount = items.length;
  const bootstrapUrl = `${GRAPH}/mailFolders/${encodeURIComponent(target.id)}/messages/delta?$select=${encodeURIComponent(GRAPH_METADATA_SELECT)}&$top=${PAGE_SIZE}`;
  const pauseAt = (url: string, offset: number) => {
    if (offset > 0 || (url !== bootstrapUrl && url !== cursor?.deltaLink)) {
      deltaNextLink = url;
      deltaPageOffset = offset;
    }
    const active = Boolean(deltaNextLink || deltaPageOffset > 0);
    outDeltaSnapshotWatermarkMs = active ? snapshotWatermarkMs : null;
    outSnapshotSeenAtWatermark = active ? snapshotSeenAtWatermark : [];
    truncated = true;
  };
  const runGraphQuery = async (initialUrl: string, firstOffset: number) => {
    let endpoint: string | null = initialUrl;
    for (let page = 0; page < maxPages && endpoint; page++) {
      const startOffset = page === 0 ? firstOffset : 0;
      if (shouldPauseBeforePage(items.length, page, startOffset)) {
        pauseAt(endpoint, startOffset);
        break;
      }
      const data: {
        value: Parameters<typeof graphSummaryOf>[0][];
        "@odata.nextLink"?: string;
        "@odata.deltaLink"?: string;
      } = await callProxy(deps, account, graphList, { method: "GET", endpoint, signal });
      const rawRows = uniqueById(
        data.value.filter((row) => row.parentFolderId === target.id).map((row) => graphSummaryOf(row)),
      );
      let idx = startOffset;
      while (idx < rawRows.length) {
        const summary = rawRows[idx] as ComposioSummary;
        if (!seenIds.has(summary.id) && isNewAfterCursor(summary, filterCursor, ignoredSet)) {
          if (items.length >= MAX_PENDING_IDS) {
            pauseAt(endpoint, idx);
            return;
          }
          seenIds.add(summary.id);
          items.push(summary);
        }
        idx++;
      }
      deltaPageOffset = 0;
      const nextLink = data["@odata.nextLink"] ? assertValidGraphLink(data["@odata.nextLink"]) : null;
      if (nextLink) {
        if (items.length >= maxItems || page === maxPages - 1) {
          deltaNextLink = nextLink;
          outDeltaSnapshotWatermarkMs = snapshotWatermarkMs;
          outSnapshotSeenAtWatermark = snapshotSeenAtWatermark;
          truncated = true;
          break;
        }
        endpoint = nextLink;
        continue;
      }
      deltaNextLink = null;
      terminalDeltaLink = data["@odata.deltaLink"] ? assertValidGraphLink(data["@odata.deltaLink"]) : null;
      endpoint = null;
    }
  };
  // Never replay the prior deltaLink or bootstrapUrl while draining a captured terminal delta page.
  if (!cursor?.deltaPendingLink) {
    if (overflowIds.length === 0 && failedIds.length === 0 && items.length < maxItems) {
      if (cursor?.deltaNextLink || cursor?.deltaLink) {
        try {
          await runGraphQuery(
            assertValidGraphLink((cursor.deltaNextLink ?? cursor.deltaLink) as string),
            cursor.deltaNextLink ? (cursor.deltaPageOffset ?? 0) : 0,
          );
        } catch (err) {
          if (!(err instanceof HttpError && err.status === 410 && err.code === "mail.cursor_expired")) {
            throw err;
          }
          deltaLink = null;
          deltaPendingLink = null;
          deltaNextLink = null;
          deltaPageOffset = 0;
          terminalDeltaLink = null;
          outDeltaSnapshotWatermarkMs = null;
          outSnapshotSeenAtWatermark = [];
          for (const item of items.slice(drainedCount)) seenIds.delete(item.id);
          items.length = drainedCount;
          truncated = false;
          await runGraphQuery(bootstrapUrl, 0);
        }
      } else {
        await runGraphQuery(bootstrapUrl, 0);
      }
    } else {
      truncated = true;
    }
  }
  sortSummaries(items);
  const overflowed = items.length > maxItems;
  if (overflowed) overflowIds.push(...items.slice(maxItems).map((i) => i.id));
  const hasPendingWork = overflowIds.length > 0 || failedIds.length > 0;
  const freezeGraph = (pendingLink: string | null) => {
    deltaPendingLink = pendingLink;
    outDeltaSnapshotWatermarkMs =
      pendingLink || deltaNextLink || deltaPageOffset > 0 || hasPendingWork ? snapshotWatermarkMs : null;
    outSnapshotSeenAtWatermark = outDeltaSnapshotWatermarkMs !== null ? snapshotSeenAtWatermark : [];
  };
  if (cursor?.deltaPendingLink) {
    deltaNextLink = null;
    deltaPageOffset = 0;
    deltaLink = hasPendingWork ? (cursor.deltaLink ?? null) : cursor.deltaPendingLink;
    freezeGraph(hasPendingWork ? cursor.deltaPendingLink : null);
    if (hasPendingWork) truncated = true;
  } else if (!deltaNextLink && deltaPageOffset === 0) {
    deltaLink = hasPendingWork
      ? (cursor?.deltaLink ?? null)
      : (terminalDeltaLink ?? cursor?.deltaLink ?? null);
    freezeGraph(hasPendingWork ? terminalDeltaLink : null);
  } else {
    freezeGraph(null);
  }
  return {
    ...EMPTY_BATCH_FIELDS,
    items: items.slice(0, maxItems),
    failedIds,
    overflowIds,
    truncated: truncated || overflowed,
    snapshotSeenAtWatermark: outSnapshotSeenAtWatermark,
    deltaLink,
    deltaPendingLink,
    deltaNextLink,
    deltaPageOffset,
    deltaSnapshotWatermarkMs: outDeltaSnapshotWatermarkMs,
  };
}
