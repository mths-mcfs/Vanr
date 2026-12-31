import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, useToast } from "@vanr/ui";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";

export function UntrustedPageBanner({
  workspaceId,
  page,
  canPromote,
  onPromoted,
}: {
  workspaceId: string;
  page: WikiPage;
  canPromote: boolean;
  onPromoted: () => Promise<void>;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const toast = useToast();
  const client = useVanrClient();
  const queries = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const promote = useApiMutation("promoteWikiPageTrust", {
    onSuccess: async (saved, args) => {
      setConfirming(false);
      const pageKey = queryKey(client, "getWikiPage", { workspaceId, pageId: args.pageId });
      await queries.cancelQueries({ queryKey: pageKey, exact: true });
      queries.setQueryData<WikiPage>(pageKey, saved);
      await onPromoted();
      toast.push({ tone: "success", title: t("trust.promotedToast", { title: saved.title }) });
    },
    onError: (error) => {
      setConfirming(false);
      if (isApiError(error) && error.status === 409) void onPromoted();
    },
  });

  if (page.untrusted !== true) return null;

  const reason = page.untrustedReason?.trim() ?? "";

  return (
    <>
      <Callout
        tone="warning"
        role="status"
        className="wiki-untrusted"
        title={t("trust.bannerTitle")}
        actions={
          canPromote ? (
            <Button
              size="sm"
              variant="primary"
              loading={promote.isPending}
              onClick={() => setConfirming(true)}
            >
              {t("trust.promote")}
            </Button>
          ) : undefined
        }
      >
        <p>{t("trust.bannerBody")}</p>
        {reason !== "" && <p className="wiki-untrusted__reason">{t("trust.reason", { reason })}</p>}
        {promote.isError && (
          <p className="wiki-untrusted__error" role="alert">
            {describe(promote.error)}
          </p>
        )}
      </Callout>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !promote.isPending) setConfirming(false);
        }}
        title={t("trust.confirmTitle", { title: page.title })}
        description={t("trust.confirmBody")}
        confirmLabel={t("trust.promote")}
        cancelLabel={common("action.cancel")}
        confirming={promote.isPending}
        onConfirm={() => {
          if (promote.isPending) return;
          promote.mutate({
            workspaceId,
            pageId: page.slug,
            body: { parentVersion: page.version },
          });
        }}
      />
    </>
  );
}
