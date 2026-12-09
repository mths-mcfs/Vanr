// The workspace's Principal Agent. Its settings section (`/settings/agent`), its page (`/agents/$agentId`)
// and its memory page (`/agents/$agentId/memory`) are one place: who it is, its model and instructions, what
// it may do without asking, its limits, its skills, and rows into what is too long for the page (memory,
// activity, where it works, its browser, the lab). Such a row opens a sub-view of the same address
// (`?view=`), so it has an address of its own and the browser's back closes it. Everyone in the workspace
// reads the place; the controls follow what the server lets the person change (see useAgentRights).
import { ApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentCommandPolicy, AgentDetail } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Callout,
  EmptyState,
  Group,
  IdentityRow,
  Meter,
  Row,
  Screen,
  SwitchRow,
  Tile,
} from "@vanr/ui";
import { ArrowLeft } from "lucide-react";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { z } from "zod";
import { AppLink, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { Activity } from "./Activity.tsx";
import { AgentSkills } from "./AgentSkills.tsx";
import { BrowserView, Environment } from "./Environment.tsx";
import { Instructions } from "./Instructions.tsx";
import { Lab } from "./Lab.tsx";
import { MemoryFiles, MemoryPanel } from "./Memory.tsx";
import { Model } from "./Model.tsx";
import { Settings } from "./Settings.tsx";
import { type AgentRights, PartError, PartLoading, useAgentRights, useOutcome } from "./shared.tsx";

/** What opens over the place, each from a row of it. */
const VIEWS = [
  "profile",
  "model",
  "instructions",
  "memory",
  "activity",
  "environment",
  "browser",
  "lab",
] as const;
type View = (typeof VIEWS)[number];
/** The tabs of the place before it had sub-views: an old address opens what took the tab's place. */
const FROM_TAB: Record<string, View | undefined> = {
  settings: "profile",
  model: "model",
  instructions: "instructions",
  memory: "memory",
  activity: "activity",
  environment: "environment",
  lab: "lab",
};
const PlaceSearch = z.object({ view: z.enum(VIEWS).optional(), tab: z.string().optional() });
const NO_VIEW: z.infer<typeof PlaceSearch> = {};
/** The views that hold something wider than a form: the live browser. */
const WIDE: ReadonlySet<View> = new Set(["browser"]);

/** A link to the place, on a view of it or on the place itself. Each address has its own. */
type LinkTo = (view?: View) => ReactElement;

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

/** `/settings/agent`: the workspace's Principal Agent. */
export function PrincipalSection() {
  const t = useMessages("agents");
  const { workspaceId } = useRouteParams("settings");
  const principal = useApiQuery("getPrincipalAgent", { workspaceId });
  if (principal.isPending) return <PartLoading />;
  if (principal.isError) {
    // A workspace that has not set its agent up yet answers that there is none.
    if (isNotFound(principal.error)) return <EmptyState title={t("principal.none")} />;
    return (
      <PartError
        title={t("profile.failed")}
        error={principal.error}
        onRetry={() => void principal.refetch()}
      />
    );
  }
  const linkTo: LinkTo = (view) => (
    <AppLink
      route="settings"
      params={{ workspaceId, section: "agent" }}
      search={view === undefined ? {} : { view }}
    />
  );
  return (
    <AgentPlace
      key={`${workspaceId}/${principal.data.id}`}
      workspaceId={workspaceId}
      agentId={principal.data.id}
      linkTo={linkTo}
      nameAs="h3"
    />
  );
}

/** `/agents/$agentId`: the same place at the agent's own address. */
export function ProfileScreen() {
  const { workspaceId, agentId } = useRouteParams("agent");
  return <AgentScreen key={`${workspaceId}/${agentId}`} workspaceId={workspaceId} agentId={agentId} />;
}

/** `/agents/$agentId/memory`: the place with its memory open. */
export function MemoryScreen() {
  const { workspaceId, agentId } = useRouteParams("agentMemory");
  return (
    <AgentScreen
      key={`${workspaceId}/${agentId}`}
      workspaceId={workspaceId}
      agentId={agentId}
      view="memory"
    />
  );
}

function AgentScreen({ workspaceId, agentId, view }: { workspaceId: string; agentId: string; view?: View }) {
  const linkTo: LinkTo = (next) => (
    <AppLink
      route="agent"
      params={{ workspaceId, agentId }}
      search={next === undefined ? {} : { view: next }}
    />
  );
  return (
    <AgentPlace
      workspaceId={workspaceId}
      agentId={agentId}
      linkTo={linkTo}
      nameAs="h1"
      fullScreen
      {...(view !== undefined && { view })}
    />
  );
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** Names the browser tab after the agent, on its own address; the settings name their own. */
function AgentTitle({ name }: { name: string }) {
  useDocumentTitle(name);
  return null;
}

function AgentPlace({
  workspaceId,
  agentId,
  linkTo,
  nameAs,
  fullScreen = false,
  view: forced,
}: {
  workspaceId: string;
  agentId: string;
  linkTo: LinkTo;
  nameAs: "h1" | "h3";
  /** A screen of its own, not a section of the settings: it names the tab and loads like a screen. */
  fullScreen?: boolean;
  view?: View;
}) {
  const t = useMessages("agents");
  // The client retries only what is worth retrying: an agent that does not exist is not.
  const agent = useApiQuery("getAgent", { workspaceId, agentId });
  const rights = useAgentRights(workspaceId, agent.data);
  const search = useSearch(PlaceSearch, NO_VIEW);
  const view = forced ?? search.view ?? (search.tab === undefined ? undefined : FROM_TAB[search.tab]);
  const title = fullScreen && <AgentTitle name={agent.data?.name ?? t("profile.title")} />;

  if (agent.isPending) return fullScreen ? <ScreenLoading /> : <PartLoading />;
  if (agent.isError)
    return (
      <Column fullScreen={fullScreen}>
        {title}
        {/* A screen of its own still names itself when the agent did not arrive. */}
        {fullScreen && <h1 className="vr-visually-hidden">{t("profile.title")}</h1>}
        <PartError title={t("profile.failed")} error={agent.error} onRetry={() => void agent.refetch()} />
      </Column>
    );
  const props = { agent: agent.data, workspaceId, rights };
  if (view === undefined)
    return (
      <>
        {title}
        <Overview {...props} linkTo={linkTo} nameAs={nameAs} fullScreen={fullScreen} />
      </>
    );
  const back = (
    <>
      <ArrowLeft size={16} aria-hidden="true" /> {t("place.back", { name: agent.data.name })}
    </>
  );
  return (
    <Column fullScreen={fullScreen} wide={WIDE.has(view)}>
      {title}
      {cloneElement(linkTo() as ReactElement<{ className?: string; children?: ReactNode }>, {
        className: "agent-back",
        children: back,
      })}
      <ViewBody view={view} {...props} />
    </Column>
  );
}

/** The column the place sits in: a screen of its own, or the body of a settings section. */
function Column({
  fullScreen,
  wide = false,
  children,
}: {
  fullScreen: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  if (!fullScreen) return <div className="agent-place agent-place--section">{children}</div>;
  return (
    <Screen width={wide ? "default" : "narrow"} className="agent-place">
      {children}
    </Screen>
  );
}

function ViewBody({ view, ...props }: Props & { view: View }) {
  switch (view) {
    case "profile":
      return <Settings {...props} />;
    case "model":
      return <Model {...props} />;
    case "instructions":
      return <Instructions {...props} />;
    case "memory":
      return (
        <>
          <MemoryPanel {...props} />
          <MemoryFiles agent={props.agent} workspaceId={props.workspaceId} />
        </>
      );
    case "activity":
      return <Activity {...props} />;
    case "environment":
      return <Environment {...props} />;
    case "browser":
      return <BrowserView {...props} />;
    case "lab":
      return <Lab {...props} />;
  }
}

/** The place itself: one column of groups. */
function Overview({
  agent,
  workspaceId,
  rights,
  linkTo,
  nameAs,
  fullScreen,
}: Props & { linkTo: LinkTo; nameAs: "h1" | "h3"; fullScreen: boolean }) {
  const t = useMessages("agents");
  const archived = agent.archivedAt !== null;
  const props = { agent, workspaceId, rights };
  return (
    <Column fullScreen={fullScreen}>
      {archived && <Callout tone="warning">{t("profile.archived")}</Callout>}
      {rights.editor && !archived && <PrivateDrafts workspaceId={workspaceId} agentId={agent.id} />}
      <Group>
        <IdentityRow
          tile={
            <Tile>
              <AgentSigil
                agentId={agent.id}
                appearance={agent.appearance}
                name=""
                aria-hidden="true"
                working={agent.busy}
              />
            </Tile>
          }
          name={agent.name}
          nameAs={nameAs}
          description={agent.isPrimary === true ? t("principal.sentence") : t(`role.${agent.role}`)}
          {...(agent.busy && { value: t("team.working") })}
          link={linkTo("profile")}
        />
        <Row
          kind="property"
          title={t("model.title")}
          value={agent.testModel ? t("model.testValue") : <ModelLabel agent={agent} />}
          link={linkTo("model")}
        />
        <Row
          kind="property"
          title={t("instructions.title")}
          value={<InstructionsEdited {...props} />}
          link={linkTo("instructions")}
        />
      </Group>
      <WithoutAsking {...props} />
      <Limits {...props} linkTo={linkTo} />
      <Group label={t("place.more")}>
        <Row kind="property" title={t("memory.title")} link={linkTo("memory")} />
        <Row
          kind="property"
          title={t("activity.title")}
          {...(agent.monthRuns !== null && { value: t("place.monthRuns", { count: agent.monthRuns }) })}
          link={linkTo("activity")}
        />
        <Row kind="property" title={t("browser.title")} link={linkTo("browser")} />
        {rights.editor && !archived && <Row kind="property" title={t("lab.title")} link={linkTo("lab")} />}
      </Group>
      <AgentSkills {...props} />
    </Column>
  );
}

/** "Claude Haiku 5.5", "Claude Code · Opus": what answers for the agent. */
function ModelLabel({ agent }: { agent: AgentDetail }) {
  const t = useMessages("agents");
  const { kind, modelLabel } = agent.harness;
  if (kind === "model") return modelLabel ?? agent.model;
  return modelLabel === null ? t(`harness.kind.${kind}`) : `${t(`harness.kind.${kind}`)} · ${modelLabel}`;
}

/** "Edited 3 days ago": when the current instructions were written. */
function InstructionsEdited({ agent, workspaceId }: Props) {
  const t = useMessages("agents");
  const ago = useRelativeTime();
  const versions = useApiQuery("listAgentInstructionVersions", { workspaceId, agentId: agent.id });
  if (!versions.isSuccess) return null;
  const latest = versions.data.reduce<(typeof versions.data)[number] | undefined>(
    (found, each) => (found === undefined || each.seq > found.seq ? each : found),
    undefined,
  );
  return latest === undefined
    ? t("instructions.blank")
    : t("instructions.edited", { when: ago(latest.createdAt) });
}

/** What the agent does without waiting for a person: its commands and file writes, where it works on a machine. */
function WithoutAsking({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const args = { workspaceId, agentId: agent.id };
  const environment = useApiQuery("getAgentEnvironment", args);
  const policy = useApiQuery("getAgentCommandPolicy", args);
  // Off any machine the agent runs no command: nothing waits for a person, so there is nothing to allow.
  if (environment.data?.target == null) return null;
  return (
    <Group label={t("may.label", { name: agent.name })}>
      {policy.isError ? (
        <Row
          kind="property"
          title={t("approval.failed")}
          trailing={
            <Button variant="quiet" size="sm" onClick={() => void policy.refetch()}>
              {common("action.retry")}
            </Button>
          }
        />
      ) : (
        <CommandsSwitch
          key={policy.data?.updatedAt ?? "default"}
          saved={policy.data}
          args={args}
          rights={rights}
        />
      )}
    </Group>
  );
}

function CommandsSwitch({
  saved,
  args,
  rights,
}: {
  saved: AgentCommandPolicy | undefined;
  args: { workspaceId: string; agentId: string };
  rights: AgentRights;
}) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const save = useApiMutation("setAgentCommandPolicy", {
    invalidates: () => [{ method: "getAgentCommandPolicy" as const, args }],
    onSuccess: () => outcome.done(t("approval.saved")),
    onError: outcome.failed,
  });
  const workspaceRequires = saved?.workspaceRequires === true;
  let detail: string | undefined;
  if (workspaceRequires) detail = t("approval.workspaceRequires");
  else if (saved?.mode === "auto" && saved.sandbox === "off") detail = t("approval.noSandbox");
  else if (saved?.mode === "auto" && saved.sandbox === "unavailable")
    detail = t("approval.sandboxUnavailable");
  return (
    <SwitchRow
      title={t("may.commands")}
      {...(detail !== undefined && { detail })}
      checked={saved?.mode === "auto" && !workspaceRequires}
      disabled={saved === undefined || workspaceRequires || !rights.editLook || save.isPending}
      onCheckedChange={(on) => {
        if (saved === undefined) return;
        save.mutate({ ...args, body: { mode: on ? "auto" : "manual", rules: saved.rules } });
      }}
    />
  );
}

/** The month's budget and where the work runs. The spend comes only to whoever may view usage. */
function Limits({ agent, workspaceId, linkTo }: Props & { linkTo: LinkTo }) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const environment = useApiQuery("getAgentEnvironment", { workspaceId, agentId: agent.id });
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  const month = new Intl.DateTimeFormat(locale, { month: "long" }).format(new Date());
  const spent = agent.costThisMonthUsd;
  const budget = agent.budgetPerMonthUsd;
  const target = environment.data?.target;
  let where: ReactNode = null;
  if (environment.isSuccess)
    where =
      target == null
        ? t("limits.where.none")
        : target.kind === "cloud"
          ? t("limits.where.cloud")
          : (target.name ?? t("limits.where.runner"));
  return (
    <Group label={t("limits.label")}>
      {spent !== null && budget !== null && (
        <Row
          kind="property"
          title={t("limits.budget", { month })}
          valueTone="strong"
          value={
            <>
              <Meter
                value={spent}
                max={budget}
                label={t("limits.budget", { month })}
                valueText={t("limits.spoken", { spent: money.format(spent), budget: money.format(budget) })}
              />
              {money.format(spent)} <small>{t("limits.of", { budget: money.format(budget) })}</small>
            </>
          }
          // The budget is the sectors': they set it and spend it.
          link={<AppLink route="sectors" params={{ workspaceId }} />}
        />
      )}
      <Row kind="property" title={t("limits.where")} value={where} link={linkTo("environment")} />
    </Group>
  );
}

const PRIVATE_DRAFTS_REFRESH_MS = 30_000;

/**
 * Someone else's private drafts the agent is writing, for its owner and whoever manages agents: only how many, and a
 * stop. Whose they are and what they hold stay with the person who asked.
 */
function PrivateDrafts({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId };
  const drafts = useApiQuery("getPrivateDrafts", args, { refetchInterval: PRIVATE_DRAFTS_REFRESH_MS });
  const stop = useApiMutation("stopPrivateDrafts", {
    invalidates: () => [{ method: "getPrivateDrafts", args }],
  });
  if (!drafts.data) return null;
  return (
    <Callout
      actions={
        <Button
          variant="danger"
          disabled={stop.isPending}
          onClick={() =>
            stop.mutate(args, {
              onSuccess: () => outcome.done(t("profile.privateDraftsStopped")),
              onError: (error) => outcome.failed(error),
            })
          }
        >
          {t("profile.stopPrivateDrafts")}
        </Button>
      }
    >
      {t("profile.privateDrafts", { count: drafts.data })}
    </Callout>
  );
}
