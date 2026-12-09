// One routine: who it is (its sector's tile, its name, when it runs and where it answers, the switch), what it
// costs, its draft and its versions, then its schedule and triggers (with a webhook's address and secret), its
// steps (the instruction, or the process it starts with the run's input), and its last runs. Its editor, its
// test, its graph, its versions and each run open as sub-views of the same address.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Channel, Routine, RoutineTrigger } from "@vanr/contract";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Group,
  GroupActions,
  IdentityRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  Tile,
} from "@vanr/ui";
import { Ellipsis, Repeat } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { toneOf } from "../../sectors/shared.ts";
import { type Actors, useConfigures, useMyId, useOutcome, useSeesUsage } from "../issues/shared.tsx";
import { PartLoading } from "../parts.tsx";
import { onDomainEvent, startsProcess, useRoutineProcesses } from "./processes.ts";
import { RoutineEditor } from "./RoutineEditor.tsx";
import { RecentRuns, RunView } from "./RoutineRuns.tsx";
import { RoutineTest } from "./RoutineTest.tsx";
import { RoutineVersions } from "./RoutineVersions.tsx";
import { BackLink, LIST, type RoutineAddress, RoutineSwitch, routineLink, useRoutineGo } from "./shared.tsx";
import { useTargetText, useTriggersText, useTriggerText } from "./words.ts";

const RoutineGraph = lazy(() => import("./RoutineGraph.tsx"));

/** A routine at one of its views: its details, or the editor, test, graph, versions or run the address names. */
export function RoutinePage({
  workspaceId,
  routine,
  address,
  actors,
  channels,
}: {
  workspaceId: string;
  routine: Routine;
  address: RoutineAddress;
  actors: Actors;
  channels: Channel[];
}) {
  const shell = useMessages("shell");
  const me = useMyId();
  const configures = useConfigures(workspaceId);
  const go = useRoutineGo(workspaceId);
  const mayEdit = routine.createdBy === me || configures;
  const home = { routine: routine.id };
  // A sub-view keeps the screen's level-1 heading, heard and not shown; the routine's own view names it in its identity.
  const back = (
    <>
      <h1 className="vr-visually-hidden">{shell("route.routines")}</h1>
      <BackLink workspaceId={workspaceId} to={home} label={routine.name} />
    </>
  );
  const done = () => go(home, { replace: true });

  if (address.run !== undefined)
    return (
      <Screen width="narrow">
        {back}
        <RunView workspaceId={workspaceId} routine={routine} runId={address.run} mayEdit={mayEdit} />
      </Screen>
    );
  if (address.view === "edit" && mayEdit)
    return (
      <Screen width="narrow">
        {back}
        <RoutineEditor
          workspaceId={workspaceId}
          actors={actors}
          channels={channels}
          routine={routine}
          onClose={done}
        />
      </Screen>
    );
  if (address.view === "test" && mayEdit)
    return (
      <Screen width="narrow">
        {back}
        <RoutineTest workspaceId={workspaceId} routine={routine} onClose={done} />
      </Screen>
    );
  if (address.view === "graph")
    return (
      <Screen width="wide">
        {back}
        <Suspense fallback={<PartLoading />}>
          <RoutineGraph workspaceId={workspaceId} routine={routine} actors={actors} />
        </Suspense>
      </Screen>
    );
  if (address.view === "versions")
    return (
      <Screen width="narrow">
        {back}
        <RoutineVersions workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} actors={actors} />
      </Screen>
    );
  return (
    <Screen width="narrow" role="region" aria-label={routine.name}>
      <BackLink workspaceId={workspaceId} to={LIST} label={shell("route.routines")} />
      <Identity
        workspaceId={workspaceId}
        routine={routine}
        mayEdit={mayEdit}
        actors={actors}
        channels={channels}
      />
      <Schedule workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} actors={actors} />
      <Steps workspaceId={workspaceId} routine={routine} channels={channels} />
      <RecentRuns workspaceId={workspaceId} routine={routine} />
    </Screen>
  );
}

/** The routine's first group: who it is, its switch, its draft, cost and versions, and what can be done with it. */
function Identity({
  workspaceId,
  routine,
  mayEdit,
  actors,
  channels,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
  actors: Actors;
  channels: Channel[];
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const go = useRoutineGo(workspaceId);
  const triggersText = useTriggersText();
  const targetText = useTargetText();
  const processes = useRoutineProcesses(workspaceId, startsProcess(routine.target));
  // What a routine costs is usage: shown only to whoever may see the workspace's usage.
  const seesUsage = useSeesUsage(workspaceId);
  const [deleting, setDeleting] = useState(false);
  const channelName = (id: string) => channels.find((channel) => channel.id === id)?.name;
  // A copy runs as the person who makes it: with an agent they may set to work, answering where they can write.
  const writable = (id: string) => {
    const channel = channels.find((each) => each.id === id);
    return channel !== undefined && (channel.visibility === "public" || channel.isMember);
  };
  const mayDuplicate =
    actors.reachable.some((agent) => agent.id === routine.agentId) &&
    (routine.target.kind !== "channel" || writable(routine.target.channelId));
  const refresh = () => [
    { method: "listRoutines" as const, args: { workspaceId } },
    { method: "listRoutineRuns" as const, args: { workspaceId, routineId: routine.id } },
  ];
  const failed = (error: unknown) => outcome.failed(error);
  const run = useApiMutation("runRoutine", { invalidates: refresh, onError: failed });
  const intent = useRef<string | null>(null);
  const duplicate = useApiMutation("duplicateRoutine", { invalidates: refresh, onError: failed });
  const remove = useApiMutation("deleteRoutine", { invalidates: refresh, onError: failed });
  const status = routine.running
    ? t("recur.running")
    : routine.pausedReason === "failures"
      ? t("recur.pausedFailures", { count: routine.policy.pauseAfterFailures })
      : undefined;

  return (
    <Group>
      <IdentityRow
        tile={<Tile tone={routine.sectorId == null ? "ink" : toneOf(routine.sectorId)} icon={Repeat} />}
        name={routine.name}
        nameAs="h1"
        description={t("recur.sentence", {
          when: triggersText(routine.triggers),
          where: targetText(routine.target, channelName, (id) => processes.process(id)?.name),
        })}
        {...(status !== undefined && { value: status })}
        trailing={
          mayEdit ? (
            <RoutineSwitch workspaceId={workspaceId} routine={routine} caption={t("recur.on")} />
          ) : (
            t(routine.active ? "recur.on" : "recur.paused")
          )
        }
      />
      {routine.draft !== null && (
        <Row
          kind="property"
          title={t("recur.draft")}
          value={t("recur.draftWaits")}
          {...(mayEdit && { link: routineLink(workspaceId, { routine: routine.id, view: "edit" }) })}
        />
      )}
      {seesUsage && <Cost workspaceId={workspaceId} routineId={routine.id} />}
      <Row
        kind="property"
        title={t("recur.versions")}
        value={t("recur.versionN", { n: routine.version })}
        link={routineLink(workspaceId, { routine: routine.id, view: "versions" })}
      />
      {(mayEdit || mayDuplicate) && (
        <GroupActions>
          <Menu>
            <MenuTrigger asChild>
              <Button variant="quiet" icon={<Ellipsis size={16} />} aria-label={t("recur.more")} />
            </MenuTrigger>
            <MenuContent align="end">
              {mayDuplicate && (
                <MenuItem
                  disabled={duplicate.isPending}
                  onSelect={() =>
                    duplicate.mutate(
                      { workspaceId, routineId: routine.id, body: {} },
                      { onSuccess: () => outcome.done(t("recur.duplicated", { name: routine.name })) },
                    )
                  }
                >
                  {t("recur.duplicate")}
                </MenuItem>
              )}
              {mayEdit && (
                <MenuItem tone="danger" onSelect={() => setDeleting(true)}>
                  {t("recur.delete")}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
          {mayEdit && (
            <>
              <Button variant="quiet" onClick={() => go({ routine: routine.id, view: "edit" })}>
                {t("recur.edit")}
              </Button>
              <Button variant="quiet" onClick={() => go({ routine: routine.id, view: "test" })}>
                {t("recur.test")}
              </Button>
              <Button
                variant="primary"
                loading={run.isPending}
                onClick={() => {
                  // One key per intent: a second click, or a retry after a failure whose answer may have
                  // been lost, sends the same key, which runs once. Only a run that started ends the intent.
                  intent.current ??= crypto.randomUUID();
                  run.mutate(
                    { workspaceId, routineId: routine.id, body: { key: intent.current } },
                    {
                      onSuccess: () => {
                        intent.current = null;
                        outcome.done(t("recur.started", { name: routine.name }));
                      },
                    },
                  );
                }}
              >
                {t("recur.runNow")}
              </Button>
            </>
          )}
        </GroupActions>
      )}
      {mayEdit && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={t("recur.deleteTitle", { name: routine.name })}
          description={t("recur.deleteBody")}
          confirmLabel={t("recur.delete")}
          cancelLabel={common("action.cancel")}
          tone="danger"
          confirming={remove.isPending}
          onConfirm={() =>
            remove.mutate(
              { workspaceId, routineId: routine.id },
              {
                onSuccess: () => {
                  setDeleting(false);
                  outcome.done(t("recur.deleted", { name: routine.name }));
                  go(LIST, { replace: true });
                },
              },
            )
          }
        />
      )}
    </Group>
  );
}

function Cost({ workspaceId, routineId }: { workspaceId: string; routineId: string }) {
  const t = useMessages("work");
  const common = useMessages("common");
  const { locale } = useLocale();
  const estimate = useApiQuery("estimateRoutine", { workspaceId, routineId });
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
  if (estimate.isPending)
    return <Row kind="property" title={t("recur.cost")} value={common("state.loading")} />;
  if (estimate.isError && estimate.data === undefined)
    return (
      <Row
        kind="property"
        title={t("recur.cost")}
        value={t("recur.cost.failed")}
        trailing={
          <Button size="sm" variant="quiet" onClick={() => void estimate.refetch()}>
            {common("action.retry")}
          </Button>
        }
      />
    );
  const { upToUsd, recent } = estimate.data;
  const parts = [
    ...(upToUsd === null ? [] : [t("recur.cost.upTo", { value: usd.format(upToUsd) })]),
    ...(recent === null || recent.runs === 0
      ? []
      : [
          t("recur.cost.recent", {
            count: recent.runs,
            avg: usd.format(recent.avgUsd),
            max: usd.format(recent.maxUsd),
          }),
        ]),
  ];
  return (
    <Row
      kind="property"
      className="work-routine-row--text"
      title={t("recur.cost")}
      value={parts.length === 0 ? t("recur.cost.unknown") : parts.join(" ")}
    />
  );
}

/** A trigger's kind, as its row is titled. */
function kindKey(trigger: RoutineTrigger) {
  if (trigger.kind === "once") return "recur.form.trigger.schedule" as const;
  if (onDomainEvent(trigger)) return "recur.form.trigger.domain" as const;
  return `recur.form.trigger.${trigger.kind}` as const;
}

/** When it runs: one row per trigger (an event's filter beside it), the next run, and a webhook's address. */
function Schedule({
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
  const { locale } = useLocale();
  const triggerText = useTriggerText();
  const when = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const filterOf = (trigger: RoutineTrigger) => {
    if (trigger.kind !== "event") return undefined;
    const parts = [
      ...(onDomainEvent(trigger) ? [trigger.event] : []),
      ...(trigger.filter?.authors ?? []).map((each) => {
        const [type, id = ""] = each.split(":");
        return actors.name({ type: type === "agent" ? "agent" : "person", id });
      }),
      ...(trigger.filter?.labels ?? []),
      ...(trigger.filter?.match === undefined ? [] : [`/${trigger.filter.match}/`]),
    ];
    return parts.length === 0 ? undefined : parts.join(" · ");
  };
  return (
    <Group label={t("recur.schedule")} list={false}>
      {routine.triggers.map((trigger) => {
        const filter = filterOf(trigger);
        return (
          <Row
            key={JSON.stringify(trigger)}
            kind="property"
            title={t(kindKey(trigger))}
            {...(filter !== undefined && { detail: filter })}
            value={triggerText(trigger)}
          />
        );
      })}
      <Row
        kind="property"
        title={t("recur.nextRun")}
        value={routine.nextFireAt === null ? t("recur.noNext") : when.format(new Date(routine.nextFireAt))}
      />
      {routine.triggers.some((trigger) => trigger.kind === "webhook") && (
        <Webhook workspaceId={workspaceId} routine={routine} mayEdit={mayEdit} />
      )}
    </Group>
  );
}

/** What it does: the instruction and where it answers, or the process it starts with the run's input. */
function Steps({
  workspaceId,
  routine,
  channels,
}: {
  workspaceId: string;
  routine: Routine;
  channels: Channel[];
}) {
  const t = useMessages("work");
  const targetText = useTargetText();
  const target = routine.target;
  const processes = useRoutineProcesses(workspaceId, startsProcess(target));
  const channelName = (id: string) => channels.find((channel) => channel.id === id)?.name;
  const graph = (
    <Row
      title={t("recur.graph.open")}
      link={routineLink(workspaceId, { routine: routine.id, view: "graph" })}
    />
  );
  if (startsProcess(target)) {
    const process = processes.process(target.processId);
    const inputs = Object.entries(target.inputMapping);
    return (
      <Group label={t("recur.steps")} list={false}>
        <Row
          kind="property"
          title={t("recur.linked.process")}
          value={process?.name ?? (processes.settled ? t("recur.process.hidden") : "…")}
        />
        {process !== undefined && (
          <>
            <Row
              kind="property"
              title={t("recur.linked.sector")}
              value={processes.sectorName(process.sectorId) ?? t("recur.process.sectorHidden")}
            />
            <Row
              kind="property"
              title={t("recur.linked.status")}
              value={t(`recur.process.status.${process.status}`)}
            />
          </>
        )}
        <Row
          kind="property"
          className="work-routine-row--text"
          title={t("recur.linked.input")}
          value={
            inputs.length === 0
              ? t("recur.linked.noInput")
              : inputs.map(([field, path]) => t("recur.linked.mapped", { field, path })).join(", ")
          }
        />
        {graph}
      </Group>
    );
  }
  return (
    <Group label={t("recur.steps")} list={false}>
      <div className="work-routine-text">
        <span className="work-routine-text__label">{t("recur.instruction")}</span>
        <p className="work-routine-text__body">{routine.prompt}</p>
      </div>
      <Row
        kind="property"
        title={t("recur.target")}
        value={targetText(target, channelName, (id) => processes.process(id)?.name)}
      />
      {graph}
    </Group>
  );
}

/** A webhook's address, and its secret: made or replaced here, shown once when it is made. */
function Webhook({
  workspaceId,
  routine,
  mayEdit,
}: {
  workspaceId: string;
  routine: Routine;
  mayEdit: boolean;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [secret, setSecret] = useState<string | null>(null);
  const make = useApiMutation("createRoutineWebhookSecret", {
    invalidates: () => [{ method: "listRoutines", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  return (
    <>
      {routine.webhookUrl !== null && (
        <Row
          kind="property"
          className="work-routine-row--text"
          title={t("recur.webhook")}
          value={<code className="work-routine-code">{routine.webhookUrl}</code>}
        />
      )}
      <Row
        kind="property"
        title={t("recur.webhook.secret")}
        value={t(routine.webhookHasSecret ? "recur.webhook.made" : "recur.webhook.none")}
        {...(mayEdit && {
          trailing: (
            <Button
              size="sm"
              variant="quiet"
              loading={make.isPending}
              onClick={() =>
                make.mutate(
                  { workspaceId, routineId: routine.id },
                  { onSuccess: (made) => setSecret(made.secret) },
                )
              }
            >
              {t(routine.webhookHasSecret ? "recur.webhook.replace" : "recur.webhook.make")}
            </Button>
          ),
        })}
      />
      {secret !== null && (
        <Dialog open onOpenChange={(next) => !next && setSecret(null)}>
          <DialogContent
            title={t("recur.webhook.title")}
            description={t("recur.webhook.once")}
            closeLabel={common("action.close")}
            footer={
              <Button
                variant="primary"
                onClick={() =>
                  void navigator.clipboard.writeText(secret).then(
                    () => outcome.done(t("recur.webhook.copied")),
                    (error: unknown) => outcome.failed(error),
                  )
                }
              >
                {t("recur.webhook.copy")}
              </Button>
            }
          >
            <code className="work-routine-code">{secret}</code>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
