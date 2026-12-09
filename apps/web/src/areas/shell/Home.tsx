// The start of a workspace: who works here, then a card each for the decisions waiting on the person, the
// Principal Agent, the running agents and the month's budget, and the pulse of the sectors under them. A
// workspace that is still just its creator also gets the first steps: set up a sector, bring people in, talk
// to the Principal Agent. Work runs in sectors, so no step adds an agent. Work is run from the decision queue
// and the sectors; chat is where an exception is talked through, so it has no card here.
import { useApiQuery } from "@vanr/client/react";
import { type Agent, can, type Sector, type WorkingRun } from "@vanr/contract";
import {
  AgentSigil,
  SECTOR_TONES,
  SectorBadge,
  type SectorTone,
  Skeleton,
  StatusBadge,
  Surface,
} from "@vanr/ui";
import type { ReactNode } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { agentsAtWork } from "../../frame/at-work.ts";
import { useWaitingDecisions, type WaitingState } from "../../frame/waiting.ts";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

/** How many sectors the pulse names before the link to all of them speaks for the rest. */
const SECTORS_SHOWN = 8;

export function HomeScreen() {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const { workspaceId } = useRouteParams("home");
  const { me } = useSession();
  const overview = useApiQuery("getOverview", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  const runs = useApiQuery("listActiveRuns", { workspaceId });
  const workspace = me?.workspaces.find((candidate) => candidate.id === workspaceId);
  const waiting = useWaitingDecisions(
    workspaceId,
    workspace?.role ?? "member",
    me?.user.id ?? "",
    overview.data?.myApprovalQueue,
    workspace !== undefined && me !== undefined && me !== null,
  );
  useDocumentTitle(t("route.home"));

  if (overview.isPending || agents.isPending || runs.isPending) return <ScreenLoading />;
  if (overview.isError) return <ScreenError error={overview.error} onRetry={() => void overview.refetch()} />;
  if (agents.isError) return <ScreenError error={agents.error} onRetry={() => void agents.refetch()} />;
  if (runs.isError) return <ScreenError error={runs.error} onRetry={() => void runs.refetch()} />;

  const working = agentsAtWork(agents.data, runs.data);
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    working.map((agent) => agent.name),
  );
  const { people, agents: agentCount, budgetSpentPct } = overview.data;
  const justStarted = people <= 1 || agentCount === 0;
  const canConfigure = workspace !== undefined && can(workspace.role, "configure");
  const canNamePrincipal = canConfigure && can(workspace.role, "manage_agents");
  const seesBudget =
    workspace !== undefined &&
    can(workspace.role, "view_usage") &&
    budgetSpentPct !== null &&
    budgetSpentPct > 0;
  const principal = agents.data.find((agent) => agent.isPrimary === true && agent.archivedAt === null);

  return (
    <div className="page home">
      <div className="home__head">
        <h1 className="page__title">{workspace?.name}</h1>
        <p className="page__lead">
          {t("home.census", {
            people: t("home.people", { count: people }),
            agents: t("home.agents", { count: agentCount }),
          })}{" "}
          {working.length === 0 ? t("home.idle") : t("home.working", { count: working.length, names })}
          {waiting.state === "ready" &&
            (waiting.truncated ? (
              waiting.count === 0 ? (
                <> {t("home.waitingUnchecked")}</>
              ) : (
                <> {t("home.waitingAtLeast", { count: waiting.count })}</>
              )
            ) : (
              waiting.count > 0 && <> {t("home.waiting", { count: waiting.count })}</>
            ))}
        </p>
      </div>
      <StatusCards
        workspaceId={workspaceId}
        budgetSpentPct={seesBudget ? budgetSpentPct : null}
        waiting={waiting}
        principal={principal}
        canNamePrincipal={canNamePrincipal}
        runs={runs.data}
        working={working}
      />
      <SectorPulse workspaceId={workspaceId} canCreate={canConfigure} />
      {justStarted && (
        <section className="page__section" aria-labelledby="home-start">
          <h2 className="page__heading" id="home-start">
            {t("home.start.title")}
          </h2>
          <ul className="home__steps">
            {canConfigure && (
              <li>
                <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
                  {t("home.start.sector")}
                </AppLink>
                <span>{t("home.start.sectorWhy")}</span>
              </li>
            )}
            <li>
              <AppLink className="app-link" route="settings" params={{ workspaceId, section: "members" }}>
                {t("home.start.invite")}
              </AppLink>
              <span>{t("home.start.inviteWhy")}</span>
            </li>
            <li>
              <AppLink className="app-link" route="principal" params={{ workspaceId }}>
                {t("home.start.talk")}
              </AppLink>
              <span>{t("home.start.talkWhy")}</span>
            </li>
          </ul>
        </section>
      )}
    </div>
  );
}

function StatusCards({
  workspaceId,
  budgetSpentPct,
  waiting,
  principal,
  canNamePrincipal,
  runs,
  working,
}: {
  workspaceId: string;
  /** Null when there is nothing to show this person. */
  budgetSpentPct: number | null;
  waiting: WaitingState;
  principal: Agent | undefined;
  canNamePrincipal: boolean;
  runs: readonly WorkingRun[];
  working: readonly Agent[];
}) {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const number = new Intl.NumberFormat(locale);
  const principalWorks = principal !== undefined && working.some((agent) => agent.id === principal.id);
  return (
    <ul className="home__cards" aria-label={t("home.cards")}>
      <DecisionsCard workspaceId={workspaceId} waiting={waiting} />
      <StatusCard
        label={t("home.principal.label")}
        value={principal?.name ?? t("home.principal.none")}
        unit={
          principal === undefined ? "" : t(principalWorks ? "home.principal.working" : "home.principal.idle")
        }
      >
        {principal === undefined ? (
          canNamePrincipal ? (
            <AppLink className="app-link" route="settings" params={{ workspaceId, section: "agent" }}>
              {t("home.principal.setUp")}
            </AppLink>
          ) : (
            <span>{t("home.principal.askAdmin")}</span>
          )
        ) : (
          <>
            <AgentSigil
              agentId={principal.id}
              name=""
              size="sm"
              working={principalWorks}
              aria-hidden="true"
            />
            {principal.reachable && (
              <AppLink className="app-link" route="principal" params={{ workspaceId }}>
                {t("home.principal.talk", { name: principal.name })}
              </AppLink>
            )}
            {canNamePrincipal && (
              <AppLink className="app-link" route="settings" params={{ workspaceId, section: "agent" }}>
                {t("home.principal.settings")}
              </AppLink>
            )}
          </>
        )}
      </StatusCard>
      <StatusCard
        label={t("home.runs.label")}
        value={number.format(runs.length)}
        unit={t("home.runs.unit", { count: runs.length })}
      >
        {runs.length === 0 ? (
          <span>{t("home.runs.none")}</span>
        ) : (
          <span className="home__faces" aria-hidden="true">
            {working.slice(0, 6).map((agent) => (
              <AgentSigil key={agent.id} agentId={agent.id} name="" size="sm" working />
            ))}
          </span>
        )}
      </StatusCard>
      {budgetSpentPct !== null && (
        <StatusCard
          label={t("home.budget.label")}
          value={t("home.budget.value", { percent: number.format(Math.round(budgetSpentPct)) })}
          unit={t("home.budget.unit")}
        >
          <span className="home__meter" aria-hidden="true">
            <span style={{ inlineSize: `${Math.min(100, Math.max(0, budgetSpentPct))}%` }} />
          </span>
          <AppLink className="app-link" route="settings" params={{ workspaceId, section: "usage" }}>
            {t("home.budget.link")}
          </AppLink>
        </StatusCard>
      )}
    </ul>
  );
}

function DecisionsCard({ workspaceId, waiting }: { workspaceId: string; waiting: WaitingState }) {
  const t = useMessages("shell");
  const common = useMessages("common");
  const { locale } = useLocale();
  const number = new Intl.NumberFormat(locale);
  const hasWaiting = waiting.state === "ready" && (waiting.count > 0 || waiting.truncated);
  return (
    <Surface as="li" className="home__card">
      <p className="home__card-label">
        {t("home.decisions.label")}
        {hasWaiting && <span className="side__decision" aria-hidden="true" />}
      </p>
      {waiting.state === "loading" ? (
        <Skeleton />
      ) : waiting.state === "failed" ? (
        <p className="home__quiet" role="alert">
          {t("home.decisions.failed")}{" "}
          <button type="button" className="app-link-button" onClick={waiting.retry}>
            {common("action.retry")}
          </button>
        </p>
      ) : waiting.truncated && waiting.count === 0 ? (
        <p className="home__quiet">{t("home.decisions.truncatedZero")}</p>
      ) : (
        <p className="home__card-value">
          <strong>
            {waiting.count > 99
              ? "99+"
              : waiting.truncated
                ? `${number.format(waiting.count)}+`
                : number.format(waiting.count)}
          </strong>{" "}
          <span>{t("home.decisions.unit", { count: waiting.count })}</span>
        </p>
      )}
      <div className="home__card-foot">
        {waiting.state === "ready" &&
          (waiting.truncated ? (
            waiting.count > 0 &&
            (waiting.urgent > 0 ? (
              <span className="home__urgent">
                {t("home.decisions.urgentAtLeast", { count: waiting.urgent })}
              </span>
            ) : (
              <span>{t("home.decisions.truncatedMore")}</span>
            ))
          ) : waiting.count === 0 ? (
            <span>{t("home.decisions.none")}</span>
          ) : (
            waiting.urgent > 0 && (
              <span className="home__urgent">{t("home.decisions.urgent", { count: waiting.urgent })}</span>
            )
          ))}
        <AppLink className="app-link" route="decisions" params={{ workspaceId }}>
          {t("home.decisions.link")}
        </AppLink>
      </div>
    </Surface>
  );
}

function StatusCard({
  label,
  value,
  unit,
  decision = false,
  children,
}: {
  label: string;
  value: string;
  unit: string;
  /** Something here waits for the person to decide. */
  decision?: boolean;
  children: ReactNode;
}) {
  return (
    <Surface as="li" className="home__card">
      <p className="home__card-label">
        {label}
        {decision && <span className="side__decision" aria-hidden="true" />}
      </p>
      <p className="home__card-value">
        <strong>{value}</strong>
        {unit !== "" && (
          <>
            {" "}
            <span>{unit}</span>
          </>
        )}
      </p>
      <div className="home__card-foot">{children}</div>
    </Surface>
  );
}

/** A sector's tone, the same on every screen: picked from its id. */
function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/**
 * The sectors at a glance: how many run and how many their kill switch holds, then each one, paused first.
 * A help beside the cards, never a gate: while it loads or if it fails, the rest of the home stays.
 */
function SectorPulse({ workspaceId, canCreate }: { workspaceId: string; canCreate: boolean }) {
  const t = useMessages("shell");
  const common = useMessages("common");
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} });
  const live = (sectors.data ?? [])
    .filter((sector) => sector.archivedAt === null)
    .sort(
      (a, b) => Number(b.status === "paused") - Number(a.status === "paused") || a.name.localeCompare(b.name),
    );
  const paused = live.filter((sector) => sector.status === "paused").length;
  return (
    <section className="page__section home__pulse" aria-labelledby="home-sectors">
      <div className="home__pulse-head">
        <h2 className="page__heading" id="home-sectors">
          {t("home.sectors.title")}
        </h2>
        {live.length > 0 && (
          <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
            {t("home.sectors.all")}
          </AppLink>
        )}
      </div>
      {sectors.isPending ? (
        <Skeleton />
      ) : sectors.isError ? (
        <p className="home__quiet" role="alert">
          {t("home.sectors.failed")}{" "}
          <button type="button" className="app-link-button" onClick={() => void sectors.refetch()}>
            {common("action.retry")}
          </button>
        </p>
      ) : live.length === 0 ? (
        <p className="home__quiet">
          {t("home.sectors.empty")}
          {canCreate && (
            <>
              {" "}
              <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
                {t("home.sectors.create")}
              </AppLink>
            </>
          )}
        </p>
      ) : (
        <>
          <p className="home__quiet">
            {t("home.sectors.running", { count: live.length - paused })}
            {paused > 0 && (
              <>
                {" · "}
                <span className="home__urgent">{t("home.sectors.paused", { count: paused })}</span>
              </>
            )}
          </p>
          <ul className="home__sectors" aria-label={t("home.sectors.title")}>
            {live.slice(0, SECTORS_SHOWN).map((sector) => (
              <li key={sector.id}>
                <SectorLink workspaceId={workspaceId} sector={sector} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function SectorLink({ workspaceId, sector }: { workspaceId: string; sector: Sector }) {
  const t = useMessages("shell");
  const paused = sector.status === "paused";
  return (
    <AppLink
      className="home__sector"
      route="sector"
      params={{ workspaceId, sectorId: sector.id }}
      aria-label={t(paused ? "home.sectors.pausedOne" : "home.sectors.runningOne", { name: sector.name })}
    >
      <SectorBadge
        name={sector.name}
        tone={sectorTone(sector.id)}
        pausedLabel={paused ? t("home.sectors.state.paused") : undefined}
      />
      <StatusBadge
        status={paused ? "paused" : "running"}
        label={t(paused ? "home.sectors.state.paused" : "home.sectors.state.running")}
      />
    </AppLink>
  );
}
