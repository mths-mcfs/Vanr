// The team: the workspace's Principal Agent first, the coordinator across its sectors; then every other
// agent, grouped by the person who answers for it, at work or idle, with the delegations of the last day.
// Picking an agent opens its card beside the list (below it on a narrow screen); Escape closes it. Who is at work comes from the active runs, which the run events
// refetch; a delegation refetches the team, and one that arrives after the first load is marked new.
import { useApiQuery } from "@vanr/client/react";
import type { Team, TeamAgent, WorkingRun } from "@vanr/contract";
import { AgentSigil, Button, Chip, EmptyState, StatusBadge, Surface } from "@vanr/ui";
import { Crown, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { RUN_BADGE, useAgentRights } from "./shared.tsx";

/** How a live run reads on the team: at work, or waiting on a person. */
function standing({ status }: WorkingRun) {
  return status === "paused_for_approval" || status === "paused_for_input"
    ? ({ badge: RUN_BADGE[status], label: `run.${status}` } as const)
    : ({ badge: "running", label: "team.working" } as const);
}

type Group = { key: string; name: string | null; agents: TeamAgent[] };

/**
 * The agents by owner, in the team's order of people; agents whose owner is not a member go last. The
 * Principal Agent (`principalId`) stands apart, so it is left out of the groups.
 */
export function groupByOwner(team: Team, principalId: string | null = null): Group[] {
  const groups: Group[] = [];
  const others = team.agents.filter((agent) => agent.id !== principalId);
  for (const person of team.people) {
    const agents = others.filter((agent) => agent.ownerUserId === person.userId);
    if (agents.length > 0) groups.push({ key: person.userId, name: person.name, agents });
  }
  const people = new Set(team.people.map((person) => person.userId));
  const orphans = others.filter((agent) => !people.has(agent.ownerUserId));
  if (orphans.length > 0) groups.push({ key: "", name: null, agents: orphans });
  return groups;
}

const delegationKey = (delegation: Team["delegations"][number]) =>
  `${delegation.requesterAgentId}:${delegation.delegateAgentId}:${delegation.at}`;

export function TeamScreen() {
  const { workspaceId } = useRouteParams("agents");
  // Another workspace starts over: its delegations are not new, and no card stays open.
  return <TeamView key={workspaceId} workspaceId={workspaceId} />;
}

function TeamView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("agents");
  const shell = useMessages("shell");
  const go = useGo();
  const rights = useAgentRights(workspaceId);
  const ago = useRelativeTime();
  const team = useApiQuery("getTeam", { workspaceId });
  const runs = useApiQuery("listActiveRuns", { workspaceId });
  // Only the list of agents says which one is the Principal Agent; without it the team still shows.
  const agents = useApiQuery("listAgents", { workspaceId });
  const [selected, setSelected] = useState<string | null>(null);
  // The delegations known at the first answer; any other one is new to this visit.
  const seen = useRef<Set<string> | null>(null);
  if (seen.current === null && team.data !== undefined) {
    seen.current = new Set(team.data.delegations.map(delegationKey));
  }
  useDocumentTitle(shell("route.agents"));

  useEffect(() => {
    if (selected === null) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [selected]);

  if (team.isPending || runs.isPending) return <ScreenLoading />;
  if (team.isError || runs.isError) {
    const failed = team.isError ? team : runs;
    return (
      <ScreenError
        title={t("team.failed")}
        error={failed.error}
        onRetry={() => void failed.refetch()}
        namespace="agents"
      />
    );
  }
  // The run each busy agent shows: with several, the one that started last.
  const doing = new Map(
    runs.data.toSorted((a, b) => a.startedAt.localeCompare(b.startedAt)).map((run) => [run.agentId, run]),
  );
  const names = new Map(team.data.agents.map((agent) => [agent.id, agent.name]));
  const people = new Map(team.data.people.map((person) => [person.userId, person.name]));
  const card = team.data.agents.find((agent) => agent.id === selected);
  const principalId = agents.data?.find((agent) => agent.isPrimary === true)?.id ?? null;
  const principal = team.data.agents.find((agent) => agent.id === principalId);
  const groups = groupByOwner(team.data, principal?.id ?? null);
  const add = rights.manage && (
    <Button variant="primary" onClick={() => void go("agentNew", { workspaceId })}>
      {t("team.add")}
    </Button>
  );

  return (
    <div className="page page--wide">
      <header className="agents-head">
        <h1 className="page__title">{shell("route.agents")}</h1>
        {team.data.agents.length > 0 && add}
      </header>
      {team.data.agents.length === 0 ? (
        <EmptyState
          className="page__narrow"
          title={t("team.empty.title")}
          description={t(rights.manage ? "team.empty.body" : "team.empty.ask")}
          action={add || undefined}
        />
      ) : (
        <div className={card === undefined ? "team" : "team team--open"}>
          <div className="team__groups">
            {principal !== undefined ? (
              <PrincipalSpotlight
                agent={principal}
                doing={doing.get(principal.id)}
                workspaceId={workspaceId}
              />
            ) : (
              agents.isSuccess &&
              rights.principal && <p className="team__no-principal page__muted">{t("principal.none")}</p>
            )}
            <div className="team__intro">
              <p className="page__muted">{t("team.count", { count: team.data.agents.length })}</p>
              <p className="page__muted">
                {t("team.specialists")}{" "}
                <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
                  {t("sectors.open")}
                </AppLink>
              </p>
            </div>
            {groups.map((group) => {
              const heading = group.name === null ? t("team.noOwner") : t("team.owner", { name: group.name });
              return (
                <section key={group.key} className="page__section" aria-label={heading}>
                  <h2 className="page__heading">{heading}</h2>
                  <ul className="team__gallery" aria-label={heading}>
                    {group.agents.map((agent) => (
                      <AgentTile
                        key={agent.id}
                        agent={agent}
                        doing={doing.get(agent.id)}
                        open={selected === agent.id}
                        onToggle={() => setSelected(selected === agent.id ? null : agent.id)}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
            <section className="page__section" aria-label={t("team.delegations")}>
              <h2 className="page__heading">{t("team.delegations")}</h2>
              {team.data.delegations.length === 0 ? (
                <p className="page__muted">{t("team.delegations.empty")}</p>
              ) : (
                <ul className="team__delegations" aria-label={t("team.delegations")}>
                  {team.data.delegations.map((delegation) => {
                    const fresh = seen.current !== null && !seen.current.has(delegationKey(delegation));
                    return (
                      <li
                        key={delegationKey(delegation)}
                        className={fresh ? "team__delegation--new" : undefined}
                      >
                        {t("team.delegation", {
                          from: names.get(delegation.requesterAgentId) ?? t("team.someAgent"),
                          to: names.get(delegation.delegateAgentId) ?? t("team.someAgent"),
                        })}{" "}
                        <span className="page__muted">
                          {t(`team.delegation.${delegation.status}`)} · {ago(delegation.at)}
                        </span>
                        {fresh && <Chip>{t("team.delegation.new")}</Chip>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
          {card !== undefined && (
            <AgentCard
              agent={card}
              owner={people.get(card.ownerUserId) ?? null}
              doing={doing.get(card.id)}
              workspaceId={workspaceId}
              onClose={() => setSelected(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** What an agent is doing now: idle, or its run's standing and what it is about. */
function Now({ doing }: { doing: WorkingRun | undefined }) {
  const t = useMessages("agents");
  const now = doing && standing(doing);
  return (
    <div className="team-agent__now">
      {now === undefined ? (
        <span className="team-agent__idle">{t("team.idle")}</span>
      ) : (
        <>
          <StatusBadge status={now.badge} label={t(now.label)} />
          {doing?.what && <span className="team-agent__what">{doing.what}</span>}
        </>
      )}
    </div>
  );
}

/** The workspace's Principal Agent, above the others: who coordinates, what it is doing, and the way to it. */
function PrincipalSpotlight({
  agent,
  doing,
  workspaceId,
}: {
  agent: TeamAgent;
  doing: WorkingRun | undefined;
  workspaceId: string;
}) {
  const t = useMessages("agents");
  const now = doing && standing(doing);
  return (
    <section className="team-principal" aria-label={t("principal.title")}>
      <AgentSigil
        agentId={agent.id}
        appearance={agent.appearance}
        name=""
        aria-hidden="true"
        size="lg"
        working={now?.badge === "running"}
      />
      <div className="team-principal__text">
        <Chip icon={<Crown size={14} aria-hidden="true" />}>{t("principal.badge")}</Chip>
        <h2 className="page__heading">
          {agent.name} <span className="listing__handle">@{agent.handle}</span>
        </h2>
        <p className="page__muted">{t("principal.body")}</p>
        <Now doing={doing} />
      </div>
      <div className="team-principal__actions">
        {agent.reachable && (
          <AppLink className="app-link" route="dmAgent" params={{ workspaceId, agentId: agent.id }}>
            {t("card.message", { name: agent.name })}
          </AppLink>
        )}
        <AppLink className="app-link" route="agent" params={{ workspaceId, agentId: agent.id }}>
          {t("card.profile")}
        </AppLink>
      </div>
    </section>
  );
}

/** One agent of the gallery: its face, its name and what it is doing now. Anywhere on it opens its card. */
function AgentTile({
  agent,
  doing,
  open,
  onToggle,
}: {
  agent: TeamAgent;
  /** The run under way; undefined while the agent is idle. */
  doing: WorkingRun | undefined;
  open: boolean;
  onToggle: () => void;
}) {
  const now = doing && standing(doing);
  return (
    <li className="team-agent" data-open={open || undefined}>
      <div className="team-agent__head">
        <AgentSigil
          agentId={agent.id}
          appearance={agent.appearance}
          name=""
          aria-hidden="true"
          working={now?.badge === "running"}
        />
        <div className="team-agent__who">
          <button type="button" className="team-agent__name" aria-pressed={open} onClick={onToggle}>
            {agent.name}
          </button>
          <span className="listing__handle">@{agent.handle}</span>
        </div>
      </div>
      <Now doing={doing} />
    </li>
  );
}

function AgentCard({
  agent,
  owner,
  doing,
  workspaceId,
  onClose,
}: {
  agent: TeamAgent;
  owner: string | null;
  doing: WorkingRun | undefined;
  workspaceId: string;
  onClose: () => void;
}) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const now = doing && standing(doing);
  const card = useRef<HTMLElement>(null);
  // Below the list on a narrow screen, the card would open out of sight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each agent picked brings the card back into view.
  useEffect(() => {
    card.current?.scrollIntoView({ block: "nearest" });
  }, [agent.id]);
  return (
    <Surface ref={card} variant="card" className="team__card" role="region" aria-label={agent.name}>
      <header className="team__card-head">
        <AgentSigil
          agentId={agent.id}
          appearance={agent.appearance}
          name=""
          aria-hidden="true"
          size="lg"
          working={now?.badge === "running"}
        />
        <div className="team__card-name">
          <h2 className="page__heading">{agent.name}</h2>
          <span className="listing__handle">@{agent.handle}</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          icon={<X size={16} />}
          aria-label={common("action.close")}
          onClick={onClose}
        />
      </header>
      <dl className="agent-facts">
        <dt>{t("card.role")}</dt>
        <dd>{t(`role.${agent.role}`)}</dd>
        <dt>{t("card.owner")}</dt>
        <dd>{owner ?? t("team.noOwner")}</dd>
        <dt>{t("card.availability")}</dt>
        <dd>{t(now?.label ?? "team.idle")}</dd>
        {agent.useWhen !== "" && (
          <>
            <dt>{t("card.useWhen")}</dt>
            <dd>{agent.useWhen}</dd>
          </>
        )}
      </dl>
      <div className="section-form__actions">
        <AppLink className="app-link" route="agent" params={{ workspaceId, agentId: agent.id }}>
          {t("card.profile")}
        </AppLink>
        {agent.reachable && (
          <AppLink className="app-link" route="dmAgent" params={{ workspaceId, agentId: agent.id }}>
            {t("card.message", { name: agent.name })}
          </AppLink>
        )}
      </div>
    </Surface>
  );
}
