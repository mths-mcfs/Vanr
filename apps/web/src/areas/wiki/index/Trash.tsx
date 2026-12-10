// The wiki's trash, a sub-view of the index (`?view=trash`): one group, a row per page moved there,
// with its folder, who moved it and when, and when it is gone for good (30 days after). Who may bring
// one back or delete it for good is the server's answer per page (its author or an admin); everyone
// else is told who can.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import { Button, Callout, EmptyState, Group, Icon, Row } from "@vanr/ui";
import { RotateCcw, Trash2 } from "lucide-react";
import { useGo } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useActorName, useWikiRefresh } from "../shared.tsx";

export function TrashView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("wiki");
  const describe = useErrorMessage("wiki");
  const when = useRelativeTime();
  const name = useActorName(workspaceId);
  const go = useGo();
  const refresh = useWikiRefresh(workspaceId);
  useDocumentTitle(t("trash.title"));
  const trash = useApiQuery("getWikiTrash", { workspaceId }, { refetchOnMount: "always" });
  const restore = useApiMutation("restoreWikiTrash", {
    onSuccess: async (page) => {
      await refresh();
      await go("wikiPage", { workspaceId, pageId: page.slug });
    },
  });
  const purge = useApiMutation("deleteWikiTrash", { onSuccess: () => refresh() });
  const failure = restore.error ?? purge.error;

  if (trash.isPending) return <ScreenLoading />;
  if (trash.isError)
    return (
      <ScreenError
        title={t("trash.failed")}
        error={trash.error}
        onRetry={() => void trash.refetch()}
        namespace="wiki"
      />
    );
  if (trash.data.length === 0)
    return <EmptyState title={t("trash.empty.title")} description={t("trash.empty.body")} />;
  return (
    <>
      {failure !== null && (
        <Callout tone="danger" role="alert">
          {describe(failure)}
        </Callout>
      )}
      <Group label={t("trash.title")}>
        {trash.data.map((page) => (
          <Row
            key={page.slug}
            title={
              <>
                {page.folder !== "" && <span className="wiki-trash__folder">{page.folder} / </span>}
                <span>{page.title}</span>
              </>
            }
            detail={
              page.deletedBy === null
                ? t("trash.deleted", { when: when(page.deletedAt) })
                : t("trash.deletedBy", { who: name(page.deletedBy), when: when(page.deletedAt) })
            }
            value={t("trash.expires", { when: when(page.expungeAt) })}
            trailing={
              page.canPurge ? (
                <span className="wiki-trash__actions">
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<Icon icon={RotateCcw} />}
                    loading={restore.isPending && restore.variables?.trashId === page.slug}
                    aria-label={t("trash.restoreNamed", { title: page.title })}
                    onClick={() => restore.mutate({ workspaceId, trashId: page.slug })}
                  >
                    {t("trash.restore")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={Trash2} />}
                    loading={purge.isPending && purge.variables?.trashId === page.slug}
                    aria-label={t("trash.purgeNamed", { title: page.title })}
                    onClick={() => purge.mutate({ workspaceId, trashId: page.slug })}
                  />
                </span>
              ) : (
                t("trash.whoRestores")
              )
            }
          />
        ))}
      </Group>
    </>
  );
}
