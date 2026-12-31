import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { queryKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { WikiPage } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, useToast } from "@vanr/ui";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";

type PendingConfirm = { slug: string; version: number; title: string };

export function UntrustedPageBanner({
  workspaceId,
  page,
  canPromote,
  unpublished,
  onPromoted,
}: {
  workspaceId: string;
  page: WikiPage;
  canPromote: boolean;
  unpublished: boolean;
  onPromoted: () => Promise<void>;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const toast = useToast();
  const client = useVanrClient();
  const queries = useQueryClient();
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const promote = useApiMutation("promoteWikiPageTrust", {
    onSuccess: async (saved, args) => {
      setPending(null);
      const pageKey = queryKey(client, "getWikiPage", { workspaceId, pageId: args.pageId });
      await queries.cancelQueries({ queryKey: pageKey, exact: true });
      queries.setQueryData<WikiPage>(pageKey, (prev) =>
        prev !== undefined && prev.version > saved.version ? prev : saved,
      );
      await onPromoted();
      toast.push({ tone: "success", title: t("trust.promotedToast", { title: saved.title }) });
    },
    onError: (error) => {
      setPending(null);
      if (isApiError(error) && error.status === 409) void onPromoted();
    },
  });

  const isStaleTarget =
    pending !== null &&
    (!canPromote ||
      unpublished ||
      page.untrusted !== true ||
      pending.slug !== page.slug ||
      pending.version !== page.version);

  useEffect(() => {
    if (isStaleTarget && !promote.isPending) setPending(null);
  }, [isStaleTarget, promote.isPending]);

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
              disabled={unpublished}
              onClick={() => setPending({ slug: page.slug, version: page.version, title: page.title })}
            >
              {t("trust.promote")}
            </Button>
          ) : undefined
        }
      >
        <p>{t("trust.bannerBody")}</p>
        {reason !== "" && <p className="wiki-untrusted__reason">{t("trust.reason", { reason })}</p>}
        {canPromote && unpublished && <p className="wiki-untrusted__note">{t("trust.publishFirst")}</p>}
        {promote.isError && (
          <p className="wiki-untrusted__error" role="alert">
            {describe(promote.error)}
          </p>
        )}
      </Callout>
      <ConfirmDialog
        open={pending !== null && (promote.isPending || !isStaleTarget)}
        onOpenChange={(open) => {
          if (!open && !promote.isPending) setPending(null);
        }}
        title={t("trust.confirmTitle", { title: pending?.title ?? page.title })}
        description={t("trust.confirmBody")}
        confirmLabel={t("trust.promote")}
        cancelLabel={common("action.cancel")}
        confirming={promote.isPending}
        onConfirm={() => {
          if (promote.isPending || pending === null || isStaleTarget) {
            if (isStaleTarget && !promote.isPending) setPending(null);
            return;
          }
          promote.mutate({
            workspaceId,
            pageId: pending.slug,
            body: { parentVersion: pending.version },
          });
        }}
      />
    </>
  );
}
