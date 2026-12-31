import { useQueryClient } from "@tanstack/react-query";
import { isApiError, type ResultOf } from "@vanr/client";
import { type KeyPrefix, prefixKey, queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { BaseRow } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, Icon, useToast } from "@vanr/ui";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useReplaceRow } from "./data.ts";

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
  onPromoted: (row: BaseRow) => void;
}) {
  const t = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const toast = useToast();
  const client = useVanrClient();
  const queries = useQueryClient();
  const replaceRow = useReplaceRow(workspaceId);
  const [confirming, setConfirming] = useState(false);

  const staleKeys = (rowId: string): KeyPrefix[] => [
    { method: "getBaseRow", args: { workspaceId, baseId, rowId } },
    { method: "createBaseTableQuery", args: { workspaceId } },
    { method: "createBaseTableAggregate", args: { workspaceId } },
    { method: "getBase", args: { workspaceId, baseId } },
  ];

  const promote = useApiMutation("promoteBaseRowTrust", {
    onSuccess: async (promoted, args) => {
      setConfirming(false);
      const rowKey = queryKey(client, "getBaseRow", { workspaceId, baseId, rowId: args.rowId });
      await queries.cancelQueries({ queryKey: rowKey, exact: true });
      queries.setQueryData<ResultOf<"getBaseRow">>(rowKey, (prev) =>
        prev === undefined ? prev : { ...prev, ...promoted },
      );
      replaceRow(tableId, promoted);
      onPromoted(promoted);
      toast.push({ tone: "success", title: t("row.promotedTrust") });
      await Promise.all(
        staleKeys(args.rowId).map((prefix) =>
          queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
        ),
      );
    },
    onError: (error, args) => {
      setConfirming(false);
      if (isApiError(error) && error.status === 409) {
        void Promise.all(
          staleKeys(args.rowId).map((prefix) =>
            queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
          ),
        );
      }
    },
  });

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
            onClick={() => setConfirming(true)}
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
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !promote.isPending) setConfirming(false);
        }}
        title={t("row.promoteTrustTitle")}
        description={t("row.promoteTrustBody")}
        confirmLabel={t("row.promoteTrust")}
        cancelLabel={common("action.cancel")}
        confirming={promote.isPending}
        onConfirm={() => {
          if (promote.isPending || unsaved) {
            if (unsaved) setConfirming(false);
            return;
          }
          promote.mutate({
            workspaceId,
            baseId,
            rowId: row.id,
            body: { parentVersion: row.version },
          });
        }}
      />
    </>
  );
}
