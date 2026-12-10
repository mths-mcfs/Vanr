// The trash, one group of rows: what was deleted, by whom it was made, when it went, and how many days
// are left before it is gone for good. Restoring is offered to the person who made the file and to the
// workspace's admins; when some file can't be restored by this person, a line under the group says who can.

import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { TrashedFile } from "@vanr/contract";
import { can } from "@vanr/contract";
import { Button, Callout, EmptyState, Group, Icon, Row } from "@vanr/ui";
import { RotateCcw } from "lucide-react";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { useSession } from "../../../session/react.tsx";
import { KindTile, useActorName, useRelativeTime } from "../shared.tsx";

const DAY_MS = 86_400_000;
/** The last days before a file is gone are marked. */
const SOON_DAYS = 3;
const REFRESH_MS = 60_000;

export function Trash({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("files");
  const clock = useClock();
  const { me } = useSession();
  const name = useActorName(workspaceId);
  const describe = useErrorMessage("files");
  const when = useRelativeTime();
  // A restore made elsewhere arrives as `file.updated`, which the client's table doesn't map to the
  // trash; it is also asked again every minute, like the list.
  const trash = useApiQuery(
    "getFileTrash",
    { workspaceId },
    { refetchOnMount: "always", refetchInterval: REFRESH_MS },
  );
  useInvalidateOn("file.updated", { method: "getFileTrash", args: { workspaceId } });
  const restore = useApiMutation("restoreFile", {
    invalidates: () => [
      { method: "getFileTrash", args: { workspaceId } },
      { method: "listFiles", args: { workspaceId } },
    ],
  });
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const mayRestore = (file: TrashedFile) =>
    (file.createdBy.type === "person" && file.createdBy.id === me?.user.id) || can(role, "configure");

  if (trash.isPending) return <ScreenLoading />;
  if (trash.isError) {
    return (
      <ScreenError
        title={t("trash.failed")}
        error={trash.error}
        onRetry={() => void trash.refetch()}
        namespace="files"
      />
    );
  }
  if (trash.data.length === 0) return <EmptyState title={t("trash.empty.title")} />;
  const someLocked = trash.data.some((file) => !mayRestore(file));
  return (
    <>
      {restore.isError && (
        <Callout className="drive__callout" tone="danger" role="alert" title={t("trash.restoreFailed")}>
          {describe(restore.error)}
        </Callout>
      )}
      <Group aria-label={t("trash.list")}>
        {trash.data.map((file) => {
          const days = Math.max(0, Math.ceil((Date.parse(file.expungeAt) - clock.now()) / DAY_MS));
          return (
            <Row
              key={file.id}
              className="drive-row drive-row--trash"
              leading={<KindTile kind={file.kind} />}
              title={file.title}
              detail={t("trash.madeDeleted", { name: name(file.createdBy), when: when(file.deletedAt) })}
              value={t("trash.daysLeft", { count: days })}
              valueTone={days <= SOON_DAYS ? "strong" : "muted"}
              trailing={
                mayRestore(file) ? (
                  <Button
                    size="sm"
                    variant="quiet"
                    icon={<Icon icon={RotateCcw} />}
                    loading={restore.isPending && restore.variables?.fileId === file.id}
                    aria-label={t("trash.restoreNamed", { title: file.title })}
                    onClick={() => restore.mutate({ workspaceId, fileId: file.id })}
                  >
                    {t("trash.restore")}
                  </Button>
                ) : null
              }
            />
          );
        })}
      </Group>
      <p className="drive__note">
        {t("trash.lead")}
        {someLocked && ` ${t("trash.whoRestores")}`}
      </p>
    </>
  );
}
