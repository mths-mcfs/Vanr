import { useQueryClient } from "@tanstack/react-query";
import { type BaseQueryResult, isApiError, type ResultOf } from "@vanr/client";
import { type KeyPrefix, prefixKey, queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { BaseRow } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, Icon, useToast } from "@vanr/ui";
import { ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";

type PendingConfirm = { rowId: string; version: number };
type QueryPages = { pages: BaseQueryResult[]; pageParams: unknown[] };

export function UntrustedRowBadge({ row }: { row: Pick<BaseRow, "untrusted"> }) {
  const t = useMessages("files");
  if (row.untrusted !== true) return null;
  return (
    <span className="bases__untrusted-badge">
      <Icon icon={ShieldAlert} size="sm" />
      <span>{t("row.untrustedBadge")}</span>
    </span>
  );
}

export function UntrustedRowBanner({
  workspaceId,
  baseId,
  tableId,
  row,
  unsaved,
  onPromoted,
}: {
  workspaceId: string;
  baseId: string;
  tableId: string;
  row: Pick<BaseRow, "id" | "version" | "untrusted">;
  unsaved: boolean;
  onPromoted: (row: BaseRow, parentVersion: number) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const toast = useToast();
  const client = useVanrClient();
  const queries = useQueryClient();
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const staleKeys = (rowId: string): KeyPrefix[] => [
    { method: "getBaseRow", args: { workspaceId, baseId, rowId } },
    { method: "createBaseTableQuery", args: { workspaceId } },
    { method: "createBaseTableAggregate", args: { workspaceId } },
    { method: "getBase", args: { workspaceId, baseId } },
  ];

  const promote = useApiMutation("promoteBaseRowTrust", {
    onSuccess: async (promoted, args) => {
      setPending(null);
      const rowKey = queryKey(client, "getBaseRow", { workspaceId, baseId, rowId: args.rowId });
      if (promoted.version === args.body.parentVersion + 1) {
        await queries.cancelQueries({ queryKey: rowKey, exact: true });
        let applied = false;
        queries.setQueryData<ResultOf<"getBaseRow">>(rowKey, (prev) => {
          if (prev === undefined || prev.version !== args.body.parentVersion) return prev;
          applied = true;
          return { ...prev, ...promoted };
        });
        if (applied) onPromoted(promoted, args.body.parentVersion);
      }
      queries.setQueriesData<QueryPages>(
        { queryKey: prefixKey(client, { method: "createBaseTableQuery", args: { workspaceId, tableId } }) },
        (data) => {
          if (data?.pages === undefined) return data;
          return {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              rows: page.rows.map((each) =>
                each.id === promoted.id && promoted.version > each.version ? promoted : each,
              ),
            })),
          };
        },
      );
      toast.push({ tone: "success", title: t("row.promotedTrust") });
      await Promise.all(
        staleKeys(args.rowId).map((prefix) =>
          queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
        ),
      );
    },
    onError: (error, args) => {
      setPending(null);
      if (isApiError(error) && error.status === 409) {
        void Promise.all(
          staleKeys(args.rowId).map((prefix) =>
            queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
          ),
        );
      }
    },
  });

  const isStaleTarget =
    pending !== null &&
    (unsaved || row.untrusted !== true || pending.rowId !== row.id || pending.version !== row.version);

  useEffect(() => {
    if (isStaleTarget && !promote.isPending) setPending(null);
  }, [isStaleTarget, promote.isPending]);

  if (row.untrusted !== true) return null;

  return (
    <>
      <Callout
        tone="warning"
        role="status"
        className="bases__row-alert"
        title={t("row.untrustedTitle")}
        actions={
          <Button
            size="sm"
            variant="primary"
            loading={promote.isPending}
            disabled={unsaved}
            onClick={() => setPending({ rowId: row.id, version: row.version })}
          >
            {t("row.promoteTrust")}
          </Button>
        }
      >
        <p>{t("row.untrustedBody")}</p>
        {unsaved && <p className="bases__untrusted-note">{t("row.promoteSaveFirst")}</p>}
        {promote.isError && (
          <p className="bases__error" role="alert">
            {describe(promote.error)}
          </p>
        )}
      </Callout>
      <ConfirmDialog
        open={pending !== null && (promote.isPending || !isStaleTarget)}
        onOpenChange={(open) => {
          if (!open && !promote.isPending) setPending(null);
        }}
        title={t("row.promoteTrustTitle")}
        description={t("row.promoteTrustBody")}
        confirmLabel={t("row.promoteTrust")}
        cancelLabel={common("action.cancel")}
        confirming={promote.isPending}
        onConfirm={() => {
          if (promote.isPending || pending === null || isStaleTarget) {
            if (isStaleTarget && !promote.isPending) setPending(null);
            return;
          }
          promote.mutate({
            workspaceId,
            baseId,
            rowId: pending.rowId,
            body: { parentVersion: pending.version },
          });
        }}
      />
    </>
  );
}
