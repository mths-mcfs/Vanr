// The rows of a view and how a row is saved. Rows come from the server's query for the view (its saved
// filter, order and group), page by page; a grouped query comes whole in one answer. A save shows at
// once in every open query of the same table, the server's answer replaces it, and a conflict or a
// failure puts the row back, reloads and says so.
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { BaseQueryResult, BaseRowBody } from "@vanr/client";
import { prefixKey, queryKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Base, BaseFilter, BaseRow, BaseTable, BaseView } from "@vanr/contract";
import { effectiveFilter, type ViewConfig } from "@vanr/engine/bases/view";
import type { PropDef } from "@vanr/engine/props";
import { useToast } from "@vanr/ui";
import { useCallback } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { type Chart, chartReady } from "./model.ts";

export const PAGE = 200;

/** The rows a view keeps: its filter with its quick filters, and the search by title. */
const narrowing = (table: BaseTable, view: BaseView, search: string) => ({
  viewId: view.id,
  filter: (effectiveFilter(view.config as ViewConfig, table.defs as PropDef[]) as BaseFilter | null) ?? null,
  ...(search !== "" && { search }),
});

type RowsAsked = { enabled?: boolean; within?: BaseFilter | undefined; limit?: number };

/**
 * The rows of a view, page by page. The view's filter (with its quick filters), sorts and group go in
 * the query itself, from the view as this screen holds it: a change shows at once, without waiting for
 * the view to be saved, and an answer never reflects a setting the person already changed.
 */
export function useRows(
  workspaceId: string,
  base: Base,
  table: BaseTable,
  view: BaseView,
  search: string,
  { enabled = true, within, limit = PAGE }: RowsAsked = {},
) {
  const client = useVanrClient();
  const args = {
    workspaceId,
    baseId: base.id,
    tableId: view.tableId,
    body: {
      ...narrowing(table, view, search),
      limit,
      sorts: view.config.sorts ?? [],
      // A grouped answer is cut at so many rows per group, and a window has to come whole.
      groupBy: within === undefined ? (view.config.groupBy ?? null) : null,
      ...(within !== undefined && { within }),
    },
  };
  return useInfiniteQuery({
    enabled,
    queryKey: queryKey(client, "createBaseTableQuery", args),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      client.call("createBaseTableQuery", { ...args, body: { ...args.body, cursor: pageParam } }, { signal }),
    getNextPageParam: (last: BaseQueryResult) => last.nextCursor,
  });
}

/** What a chart shows, added up by the server over every row the view keeps. */
export function useTotals(
  workspaceId: string,
  base: Base,
  table: BaseTable,
  view: BaseView,
  search: string,
  chart: Chart,
  enabled: boolean,
) {
  const { x, y, agg } = chart;
  return useApiQuery(
    "createBaseTableAggregate",
    {
      workspaceId,
      baseId: base.id,
      tableId: view.tableId,
      body: { ...narrowing(table, view, search), x: x?.id ?? null, y: y?.id ?? null, agg },
    },
    { enabled: enabled && chartReady(chart) },
  );
}

type Pages = { pages: BaseQueryResult[]; pageParams: unknown[] };

/** Puts a row (or takes it out) in every open query of its table. */
export function useReplaceRow(workspaceId: string) {
  const client = useVanrClient();
  const queries = useQueryClient();
  return useCallback(
    (tableId: string, row: BaseRow | string) => {
      queries.setQueriesData<Pages>(
        { queryKey: prefixKey(client, { method: "createBaseTableQuery", args: { workspaceId, tableId } }) },
        (data) => {
          if (data?.pages === undefined) return data;
          return {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              rows:
                typeof row === "string"
                  ? page.rows.filter((each) => each.id !== row)
                  : page.rows.map((each) => (each.id === row.id ? row : each)),
            })),
          };
        },
      );
    },
    [client, queries, workspaceId],
  );
}

/**
 * The saves of each row, one after the other, and the newest copy of the row the server gave back. A
 * second edit made while the first is on its way waits for it and goes with the version it produced,
 * so two quick edits of one row never conflict with each other.
 */
type Saves = {
  pending: Map<string, Promise<unknown>>;
  /** The last move in each table: a move names a neighbor, which has to be where the person saw it. */
  moves: Map<string, Promise<unknown>>;
  newest: Map<string, BaseRow>;
  /** How many saves of each row, and of each table, have not been answered yet. */
  open: { rows: Map<string, number>; tables: Map<string, number> };
  /**
   * The row as the server has it, while saves of it are on their way: as it was before the first of
   * them, then as each answer gave it back. The last answer shows this one, so a failure never puts the
   * row back where another save only showed it.
   */
  confirmed: Map<string, BaseRow>;
};
const savesByClient = new WeakMap<object, Saves>();
/** Kept per client, so another sign-in (a new client) starts with nothing. */
function savesOf(client: object): Saves {
  let saves = savesByClient.get(client);
  if (saves === undefined) {
    saves = {
      pending: new Map(),
      moves: new Map(),
      newest: new Map(),
      open: { rows: new Map(), tables: new Map() },
      confirmed: new Map(),
    };
    savesByClient.set(client, saves);
  }
  return saves;
}

/** Counts a save in or out; says how many are still open. */
function tally(open: Map<string, number>, key: string, by: 1 | -1): number {
  const left = (open.get(key) ?? 0) + by;
  if (left === 0) open.delete(key);
  else open.set(key, left);
  return left;
}

/**
 * Saves a row: shown at once, replaced by the server's answer; a conflict or failure undoes it and says why.
 * A row that moves shows at `position` until the server says where it is. While newer saves of the row
 * are on their way, an answer (even a failure) leaves what they show alone: the last one to answer
 * shows the row as the server has it. The rows are asked again once no save of the table is on its
 * way, so the answer never takes back what another save is still showing.
 */
export function useSaveRow(workspaceId: string, baseId: string) {
  const client = useVanrClient();
  const queries = useQueryClient();
  const replace = useReplaceRow(workspaceId);
  const toast = useToast();
  const t = useMessages("files");
  const describe = useErrorMessage("files");
  return useCallback(
    (row: BaseRow, patch: BaseRowBody, position?: string): Promise<BaseRow | null> => {
      const { pending, moves, newest, open, confirmed } = savesOf(client);
      const latest = () => {
        const known = newest.get(row.id);
        return known !== undefined && known.version >= row.version ? known : row;
      };
      const before = latest();
      if (tally(open.rows, row.id, 1) === 1) confirmed.set(row.id, before);
      tally(open.tables, row.tableId, 1);
      if (patch.props !== undefined || position !== undefined)
        replace(row.tableId, {
          ...before,
          props: { ...before.props, ...patch.props },
          position: position ?? before.position,
        });
      const settle = () => {
        if (tally(open.rows, row.id, -1) === 0) {
          const server = confirmed.get(row.id);
          confirmed.delete(row.id);
          if (server !== undefined) replace(row.tableId, server);
          void queries.invalidateQueries({
            queryKey: prefixKey(client, { method: "getBaseRow", args: { workspaceId, rowId: row.id } }),
          });
        }
        if (tally(open.tables, row.tableId, -1) === 0)
          void queries.invalidateQueries({
            queryKey: prefixKey(client, {
              method: "createBaseTableQuery",
              args: { workspaceId, tableId: row.tableId },
            }),
          });
      };
      const send = async (): Promise<BaseRow | null> => {
        const current = latest();
        try {
          const saved = await client.api.updateBaseRow({
            workspaceId,
            baseId,
            rowId: row.id,
            body: { ...patch, parentVersion: current.version },
          });
          newest.set(row.id, saved);
          confirmed.set(row.id, saved);
          return saved;
        } catch (error) {
          newest.delete(row.id);
          toast.push({ tone: "danger", title: t("base.saveFailed"), description: describe(error) });
          return null;
        } finally {
          settle();
        }
      };
      const moved = patch.afterId != null || patch.beforeId != null;
      const next = Promise.all([pending.get(row.id), moved && moves.get(row.tableId)]).then(send);
      pending.set(row.id, next);
      if (moved) moves.set(row.tableId, next);
      void next.finally(() => {
        if (pending.get(row.id) === next) pending.delete(row.id);
        if (moves.get(row.tableId) === next) moves.delete(row.tableId);
      });
      return next;
    },
    [client, queries, replace, toast, t, describe, workspaceId, baseId],
  );
}

/** Saves a text as a file on the person's machine (the exported CSV). A BOM keeps accents in spreadsheets. */
export function downloadText(fileName: string, text: string, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob(["\uFEFF", text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Saves a Blob as a file on the person's machine (downloaded binary XLSX workbooks). */
export function downloadBlob(fileName: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Saves binary bytes as a file on the person's machine (client-generated BI XLSX workbooks). */
export function downloadBytes(fileName: string, bytes: Uint8Array, type: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  downloadBlob(fileName, new Blob([copy], { type }));
}
