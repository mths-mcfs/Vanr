import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Routine } from "@vanr/contract";
import { Button, EmptyState, Group, Row, Screen } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { AppLink, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useActors, useConfigures, useMyId, useOutcome } from "../issues/shared.tsx";
import { RoutinePage, SecretDialog, type WebhookSecret } from "./RoutineDetails.tsx";
import { RoutineEditor } from "./RoutineEditor.tsx";
import { BackLink, LIST, RoutineAddress, RoutineSwitch, useLastResult, useRoutineGo } from "./shared.tsx";
import { useTriggersText } from "./words.ts";

export const RUNNING_REFRESH_MS = 3_000;
const IDLE_REFRESH_MS = 60_000;

export function RoutinesScreen() {
  const { workspaceId } = useRouteParams("routines");
  return <RoutinesView key={workspaceId} workspaceId={workspaceId} />;
}

/** Holds one-time webhook secret state above all sub-views so navigation never drops it. */
function RoutinesView({ workspaceId }: { workspaceId: string }) {
  const outcome = useOutcome();
  const [secret, setSecret] = useState<string | null>(null);
  const makeSecret = useApiMutation("createRoutineWebhookSecret", {
    invalidates: () => [{ method: "listRoutines", args: { workspaceId } }],
    onSuccess: (made) => setSecret(made.secret),
    onError: (error) => outcome.failed(error),
  });
  const webhook = (routineId: string): WebhookSecret => ({
    making: makeSecret.isPending && makeSecret.variables?.routineId === routineId,
    make: () => makeSecret.mutate({ workspaceId, routineId }),
  });
  return (
    <>
      <RoutinesBody workspaceId={workspaceId} webhook={webhook} />
      {secret !== null && <SecretDialog secret={secret} onClose={() => setSecret(null)} />}
    </>
  );
}

function RoutinesBody({
  workspaceId,
  webhook,
}: {
  workspaceId: string;
  webhook: (routineId: string) => WebhookSecret;
}) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const actors = useActors(workspaceId);
  const address = useSearch(RoutineAddress, LIST);
  const go = useRoutineGo(workspaceId);
  const outcome = useOutcome();
  // Deleted here because the routine view unmounts as soon as the list forgets it.
  const remove = useApiMutation("deleteRoutine", {
    invalidates: () => [{ method: "listRoutines", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  useDocumentTitle(shell("route.routines"));
  const routines = useApiQuery(
    "listRoutines",
    { workspaceId },
    {
      refetchInterval: (query) =>
        query.state.data?.some((routine) => routine.running) ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS,
    },
  );
  const channels = useApiQuery("listChannels", { workspaceId });

  if (routines.isPending) return <ScreenLoading />;
  if (routines.isError && routines.data === undefined) {
    return (
      <ScreenError
        title={t("recur.failed")}
        error={routines.error}
        onRetry={() => void routines.refetch()}
        namespace="work"
      />
    );
  }
  const noAgent = actors.reachable.length === 0;
  const channelList = channels.data ?? [];
  const title = <h1 className="vr-visually-hidden">{shell("route.routines")}</h1>;
  const back = <BackLink workspaceId={workspaceId} to={LIST} label={shell("route.routines")} />;

  if (address.view === "new" && !noAgent) {
    return (
      <Screen width="narrow">
        {title}
        {back}
        <RoutineEditor
          workspaceId={workspaceId}
          actors={actors}
          channels={channelList}
          onClose={() => go(LIST, { replace: true })}
          onCreated={(made) => go({ routine: made.id }, { replace: true })}
        />
      </Screen>
    );
  }
  if (address.routine !== undefined) {
    const routine = routines.data.find((each) => each.id === address.routine);
    if (routine === undefined)
      return (
        <Screen width="narrow">
          {title}
          {back}
          <p className="work-routine-gone">{t("recur.gone")}</p>
        </Screen>
      );
    return (
      <RoutinePage
        key={routine.id}
        workspaceId={workspaceId}
        routine={routine}
        webhook={webhook(routine.id)}
        address={address}
        actors={actors}
        channels={channelList}
        removal={{
          removing: remove.isPending,
          remove: () =>
            remove.mutate(
              { workspaceId, routineId: routine.id },
              {
                onSuccess: () => {
                  outcome.done(t("recur.deleted", { name: routine.name }));
                  go(LIST, { replace: true });
                },
              },
            ),
        }}
      />
    );
  }

  const add = (
    <Button
      variant="primary"
      icon={<Plus size={16} />}
      disabled={noAgent}
      onClick={() => go({ view: "new" })}
    >
      {t("recur.new")}
    </Button>
  );
  return (
    <Screen className="work-routines">
      {title}
      <div className="work-routines__bar">{add}</div>
      {noAgent && <p className="work-note">{t("recur.noAgent")}</p>}
      {routines.data.length === 0 ? (
        <EmptyState
          title={t("recur.empty.title")}
          description={t("recur.empty.body")}
          action={noAgent ? undefined : add}
        />
      ) : (
        <RoutineGroups workspaceId={workspaceId} routines={routines.data} />
      )}
    </Screen>
  );
}

function RoutineGroups({ workspaceId, routines }: { workspaceId: string; routines: Routine[] }) {
  const t = useMessages("work");
  // Archived sectors too: a routine may still belong to one.
  const sectors = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } }, { retry: false });
  const me = useMyId();
  const configures = useConfigures(workspaceId);
  const triggersText = useTriggersText();
  const lastResult = useLastResult();
  const sectorName = (id: string) => sectors.data?.find((sector) => sector.id === id)?.name;
  const keys = [...new Set(routines.map((routine) => routine.sectorId ?? ""))].sort((a, b) =>
    a === "" ? 1 : b === "" ? -1 : (sectorName(a) ?? "").localeCompare(sectorName(b) ?? ""),
  );
  return keys.map((key) => (
    <Group
      key={key || "none"}
      label={key === "" ? t("recur.noSector") : (sectorName(key) ?? t("recur.sectorHidden"))}
    >
      {routines
        .filter((routine) => (routine.sectorId ?? "") === key)
        .map((routine) => {
          const mayEdit = routine.createdBy === me || configures;
          return (
            <Row
              key={routine.id}
              className="work-routine-row"
              title={
                <AppLink
                  className="work-routine-row__link"
                  route="routines"
                  params={{ workspaceId }}
                  search={{ routine: routine.id }}
                >
                  {routine.name}
                </AppLink>
              }
              detail={triggersText(routine.triggers)}
              value={lastResult(routine)}
              trailing={
                mayEdit ? (
                  <RoutineSwitch workspaceId={workspaceId} routine={routine} />
                ) : routine.active ? null : (
                  t("recur.paused")
                )
              }
            />
          );
        })}
    </Group>
  ));
}
