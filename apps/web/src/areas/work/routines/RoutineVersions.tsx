// A routine's versions, newest first: who published each and when, which one runs, which one it was restored from,
// and a way back to an older one (published again as the next version, after confirming).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Routine, RoutineVersion } from "@vanr/contract";
import { Button, ConfirmDialog, Group, Row } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { type Actors, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";

export function RoutineVersions({
  workspaceId,
  routine,
  mayEdit,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
  actors: Actors;
}) {
  const t = useMessages("work");
  const versions = useApiQuery("listRoutineVersions", { workspaceId, routineId: routine.id });
  if (versions.isPending) return <PartLoading />;
  if (versions.isError && versions.data === undefined)
    return (
      <PartError
        title={t("recur.versions.failed")}
        error={versions.error}
        onRetry={() => void versions.refetch()}
      />
    );
  return (
    <Group label={t("recur.versions")} list>
      {[...versions.data]
        .sort((a, b) => b.n - a.n)
        .map((version) => (
          <VersionRow
            key={version.n}
            workspaceId={workspaceId}
            routine={routine}
            version={version}
            mayEdit={mayEdit}
            actors={actors}
          />
        ))}
    </Group>
  );
}

function VersionRow({
  workspaceId,
  routine,
  version,
  mayEdit,
  actors,
}: {
  workspaceId: string;
  routine: Routine;
  version: RoutineVersion;
  mayEdit: boolean;
  actors: Actors;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const ago = useRelativeTime();
  const outcome = useOutcome();
  // The current version the confirmation opened over is the one the restore goes over.
  const [confirming, setConfirming] = useState<number | null>(null);
  const restore = useApiMutation("restoreRoutineVersion", {
    invalidates: () => [
      { method: "listRoutines" as const, args: { workspaceId } },
      { method: "listRoutineVersions" as const, args: { workspaceId, routineId: routine.id } },
    ],
  });
  const current = version.n === routine.version;
  const by = t("recur.versions.by", { who: actors.name(version.author), when: ago(version.createdAt) });
  return (
    <Row
      title={t("recur.versionN", { n: version.n })}
      detail={
        version.restoredFrom === null
          ? by
          : `${by} · ${t("recur.versions.restoredFrom", { n: version.restoredFrom })}`
      }
      {...(current && { value: t("recur.versions.current"), valueTone: "strong" as const })}
      {...(mayEdit &&
        !current && {
          trailing: (
            <ConfirmDialog
              open={confirming !== null}
              onOpenChange={(open) => setConfirming(open ? routine.version : null)}
              trigger={
                <Button size="sm" variant="quiet">
                  {t("recur.versions.restore", { n: version.n })}
                </Button>
              }
              title={t("recur.versions.restoreTitle", { n: version.n })}
              description={t("recur.versions.restoreBody")}
              confirmLabel={t("recur.versions.restore", { n: version.n })}
              cancelLabel={common("action.cancel")}
              confirming={restore.isPending}
              onConfirm={() =>
                restore.mutate(
                  {
                    workspaceId,
                    routineId: routine.id,
                    n: String(version.n),
                    query: { version: confirming ?? routine.version },
                  },
                  {
                    onSuccess: (saved) => {
                      setConfirming(null);
                      outcome.done(t("recur.versions.restored", { name: saved.name, n: saved.version }));
                    },
                    onError: (error) => {
                      setConfirming(null);
                      outcome.failed(error);
                    },
                  },
                )
              }
            />
          ),
        })}
    />
  );
}
