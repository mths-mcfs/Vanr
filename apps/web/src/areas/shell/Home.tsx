// The start of a workspace: who works here, then a card each for the month's budget, the person's decisions
// and the running agents. A workspace that is still just its creator also gets the first steps.
import { useApiQuery } from "@vanr/client/react";
import { type Agent, can, type WorkingRun } from "@vanr/contract";
import { AgentSigil, Surface } from "@vanr/ui";
import type { ReactNode } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { agentsAtWork } from "../../frame/at-work.ts";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

export function HomeScreen() {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const { workspaceId } = useRouteParams("home");
  const { me } = useSession();
  const overview = useApiQuery("getOverview", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  const runs = useApiQuery("listActiveRuns", { workspaceId });
  const workspace = me?.workspaces.find((candidate) => candidate.id === workspaceId);
  useDocumentTitle(t("route.home"));

  if (overview.isPending || agents.isPending || runs.isPending) return <ScreenLoading />;
  if (overview.isError) return <ScreenError error={overview.error} onRetry={() => void overview.refetch()} />;
  if (agents.isError) return <ScreenError error={agents.error} onRetry={() => void agents.refetch()} />;
  if (runs.isError) return <ScreenError error={runs.error} onRetry={() => void runs.refetch()} />;

  const working = agentsAtWork(agents.data, runs.data);
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    working.map((agent) => agent.name),
  );
  const { people, agents: agentCount, myApprovalQueue, budgetSpentPct } = overview.data;
  const justStarted = people <= 1 || agentCount === 0;
  const seesBudget =
    workspace !== undefined &&
    can(workspace.role, "view_usage") &&
    budgetSpentPct !== null &&
    budgetSpentPct > 0;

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
          {myApprovalQueue > 0 && <> {t("home.approvals", { count: myApprovalQueue })}</>}
        </p>
      </div>
      <StatusCards
        workspaceId={workspaceId}
        budgetSpentPct={seesBudget ? budgetSpentPct : null}
        myApprovalQueue={myApprovalQueue}
        runs={runs.data}
        working={working}
      />
      {justStarted && (
        <section className="page__section" aria-labelledby="home-start">
          <h2 className="page__heading" id="home-start">
            {t("home.start.title")}
          </h2>
          <ul className="home__steps">
            <li>
              <AppLink className="app-link" route="agentNew" params={{ workspaceId }}>
                {t("home.start.agent")}
              </AppLink>
              <span>{t("home.start.agentWhy")}</span>
            </li>
            <li>
              <AppLink className="app-link" route="settings" params={{ workspaceId, section: "members" }}>
                {t("home.start.invite")}
              </AppLink>
              <span>{t("home.start.inviteWhy")}</span>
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
  myApprovalQueue,
  runs,
  working,
}: {
  workspaceId: string;
  /** Null when there is nothing to show this person. */
  budgetSpentPct: number | null;
  myApprovalQueue: number;
  runs: readonly WorkingRun[];
  working: readonly Agent[];
}) {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const number = new Intl.NumberFormat(locale);
  return (
    <ul className="home__cards" aria-label={t("home.cards")}>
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
      <StatusCard
        label={t("home.decisions.label")}
        value={number.format(myApprovalQueue)}
        unit={t("home.decisions.unit", { count: myApprovalQueue })}
        decision={myApprovalQueue > 0}
      >
        {myApprovalQueue === 0 ? (
          <span>{t("home.decisions.none")}</span>
        ) : (
          <AppLink className="app-link" route="approvals" params={{ workspaceId }}>
            {t("home.decisions.link")}
          </AppLink>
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
    </ul>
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
        <strong>{value}</strong> <span>{unit}</span>
      </p>
      <div className="home__card-foot">{children}</div>
    </Surface>
  );
}
