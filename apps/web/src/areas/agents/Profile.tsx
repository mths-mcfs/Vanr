// The workspace's Principal Agent in its settings section (`/settings/agent`), and an agent's own page
// (`/agents/$agentId`) until that route retires. Both show who it is, then one tab at a time (the open tab is
// in the address, `?tab=`). Everyone in the workspace reads the page; the controls of each tab follow what
// the server lets the person change (see useAgentRights).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Callout,
  Chip,
  EmptyState,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@vanr/ui";
import { Crown, Send } from "lucide-react";
import type { ReactNode } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useOutcome } from "../control/shared.tsx";
import { Activity } from "./Activity.tsx";
import { AgentSkills } from "./AgentSkills.tsx";
import { Environment } from "./Environment.tsx";
import { Instructions } from "./Instructions.tsx";
import { Lab } from "./Lab.tsx";
import { MemoryPanel } from "./Memory.tsx";
import { Model } from "./Model.tsx";
import { Settings } from "./Settings.tsx";
import { type AgentRights, PartError, PartLoading, RUN_BADGE, Section, useAgentRights } from "./shared.tsx";

/** The Principal Agent's tabs in its settings. It never works on a runner, so it has no Environment (S1). */
const PRINCIPAL_TABS = [
  "overview",
  "instructions",
  "lab",
  "memory",
  "model",
  "skills",
  "activity",
  "settings",
] as const;
/** An agent's own page, until its route retires, keeps the runner it works on. */
const TABS = [...PRINCIPAL_TABS.slice(0, 4), "environment", ...PRINCIPAL_TABS.slice(4)] as const;
type Tab = (typeof TABS)[number];
const TabSearch = z.object({ tab: z.enum(TABS).optional() });
const NO_TAB: z.infer<typeof TabSearch> = {};

/** `/settings/agent`: the workspace's Principal Agent, found among its agents. */
export function PrincipalSection() {
  const t = useMessages("agents");
  const { workspaceId } = useRouteParams("settings");
  const agents = useApiQuery("listAgents", { workspaceId });
  if (agents.isPending) return <PartLoading />;
  if (agents.isError)
    return (
      <PartError title={t("profile.failed")} error={agents.error} onRetry={() => void agents.refetch()} />
    );
  const principal = agents.data.find((agent) => agent.isPrimary === true && agent.archivedAt === null);
  if (principal === undefined) return <EmptyState title={t("principal.none")} />;
  return (
    <PrincipalSettings
      key={`${workspaceId}/${principal.id}`}
      workspaceId={workspaceId}
      agentId={principal.id}
    />
  );
}

function PrincipalSettings({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const t = useMessages("agents");
  const go = useGo();
  const agent = useApiQuery("getAgent", { workspaceId, agentId });
  const rights = useAgentRights(workspaceId, agent.data);
  if (agent.isPending) return <PartLoading />;
  if (agent.isError)
    return <PartError title={t("profile.failed")} error={agent.error} onRetry={() => void agent.refetch()} />;
  const a = agent.data;
  return (
    <>
      <Cover agent={a} />
      {rights.editor && <PrivateDrafts workspaceId={workspaceId} agentId={a.id} />}
      <AgentTabs
        agent={a}
        workspaceId={workspaceId}
        rights={rights}
        tabs={PRINCIPAL_TABS}
        onTab={(tab) =>
          void go("settings", { workspaceId, section: "agent" }, { search: { tab }, replace: true })
        }
      />
    </>
  );
}

/** `/agents/$agentId`: one agent's own page, with a way to talk to it. */
export function ProfileScreen() {
  const { workspaceId, agentId } = useRouteParams("agent");
  // Another agent is another screen: nothing typed or picked for one carries over to the next.
  return <Profile key={`${workspaceId}/${agentId}`} workspaceId={workspaceId} agentId={agentId} />;
}

function Profile({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const t = useMessages("agents");
  const go = useGo();
  // The client retries only what is worth retrying: an agent that does not exist is not.
  const agent = useApiQuery("getAgent", { workspaceId, agentId });
  const rights = useAgentRights(workspaceId, agent.data);
  useDocumentTitle(agent.data?.name ?? t("profile.title"));

  if (agent.isPending) return <ScreenLoading />;
  if (agent.isError) {
    return (
      <div className="page">
        <h1 className="page__title">{t("profile.title")}</h1>
        <PartError title={t("profile.failed")} error={agent.error} onRetry={() => void agent.refetch()} />
      </div>
    );
  }
  const a = agent.data;
  const archived = a.archivedAt !== null;
  return (
    <div className="page page--wide agent-page">
      <Cover agent={a} heading>
        {a.reachable && !archived && (
          <Button
            variant="primary"
            icon={<Send size={16} />}
            onClick={() => void go("dmAgent", { workspaceId, agentId })}
          >
            {t("card.message", { name: a.name })}
          </Button>
        )}
      </Cover>
      {archived && <Callout tone="warning">{t("profile.archived")}</Callout>}
      {rights.editor && !archived && <PrivateDrafts workspaceId={workspaceId} agentId={a.id} />}
      <AgentTabs
        agent={a}
        workspaceId={workspaceId}
        rights={rights}
        tabs={TABS}
        onTab={(tab) => void go("agent", { workspaceId, agentId }, { search: { tab }, replace: true })}
      />
    </div>
  );
}

/** Who the agent is: its face, name, handle, role, what answers for it and whether it is at work. */
function Cover({
  agent,
  heading = false,
  children,
}: {
  agent: AgentDetail;
  heading?: boolean;
  children?: ReactNode;
}) {
  const t = useMessages("agents");
  const Name = heading ? "h1" : "h3";
  return (
    <header className="agent-cover">
      <AgentSigil
        agentId={agent.id}
        appearance={agent.appearance}
        name=""
        aria-hidden="true"
        size="lg"
        working={agent.busy}
      />
      <div className="agent-cover__text">
        <Name className="page__title">{agent.name}</Name>
        <p className="agent-cover__meta">
          <span className="agent-cover__handle">@{agent.handle}</span>
          <span>{t(`role.${agent.role}`)}</span>
          <HarnessLabel agent={agent} />
          {agent.isPrimary === true && (
            <Chip icon={<Crown size={14} aria-hidden="true" />}>{t("principal.badge")}</Chip>
          )}
          {agent.busy && <Chip>{t("team.working")}</Chip>}
          {agent.testModel && <Chip>{t("profile.testModel")}</Chip>}
        </p>
      </div>
      {children}
    </header>
  );
}

function AgentTabs({
  agent,
  workspaceId,
  rights,
  tabs,
  onTab,
}: {
  agent: AgentDetail;
  workspaceId: string;
  rights: AgentRights;
  tabs: readonly Tab[];
  onTab: (tab: Tab) => void;
}) {
  const t = useMessages("agents");
  const asked = useSearch(TabSearch, NO_TAB).tab ?? "overview";
  // A tab this place does not have (Environment in the settings) opens the overview.
  const tab = tabs.includes(asked) ? asked : "overview";
  const props = { agent, workspaceId, rights };
  return (
    <div className="agent-page">
      <Tabs
        value={tab}
        onValueChange={(next) => {
          const found = tabs.find((each) => each === next);
          if (found !== undefined) onTab(found);
        }}
      >
        <TabsList aria-label={t("profile.tabs")}>
          {tabs.map((name) => (
            <TabsTrigger key={name} value={name}>
              {t(`tab.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">
          <Overview {...props} />
        </TabsContent>
        <TabsContent value="instructions">
          <Instructions {...props} />
        </TabsContent>
        <TabsContent value="lab">
          <Lab {...props} />
        </TabsContent>
        <TabsContent value="memory">
          <MemoryPanel {...props} />
          <AppLink className="app-link" route="agentMemory" params={{ workspaceId, agentId: agent.id }}>
            {t("memory.open")}
          </AppLink>
        </TabsContent>
        {tabs.includes("environment") && (
          <TabsContent value="environment">
            <Environment {...props} />
          </TabsContent>
        )}
        <TabsContent value="model">
          <Model {...props} />
        </TabsContent>
        <TabsContent value="skills">
          <AgentSkills {...props} />
        </TabsContent>
        <TabsContent value="activity">
          <Activity {...props} />
        </TabsContent>
        <TabsContent value="settings">
          <Settings {...props} />
        </TabsContent>
      </Tabs>
    </div>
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

/** "Model · Claude Haiku 5.5", "Claude Code · on Studio Mac": what answers for the agent. */
function HarnessLabel({ agent }: { agent: AgentDetail }) {
  const t = useMessages("agents");
  const label = agent.harness.modelLabel;
  return (
    <span>
      {t(`harness.kind.${agent.harness.kind}`)}
      {label !== null && ` · ${label}`}
    </span>
  );
}

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

/** What the agent did this month, and what waits for the person or was done lately. */
function Overview({ agent, workspaceId }: Props) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const inbox = useApiQuery("getAgentInbox", { workspaceId, agentId: agent.id, query: { limit: 10 } });
  return (
    <div className="agent-grid">
      {/* The month's spend comes only to whoever may view usage: for the others the server sends nulls. */}
      {(agent.monthRuns !== null || agent.costThisMonthUsd !== null || agent.budgetPerMonthUsd !== null) && (
        <Section title={t("overview.month")}>
          <dl className="agent-facts">
            {agent.monthRuns !== null && (
              <>
                <dt>{t("overview.runs")}</dt>
                <dd>{agent.monthRuns}</dd>
              </>
            )}
            {agent.costThisMonthUsd !== null && (
              <>
                <dt>{t("overview.spent")}</dt>
                <dd>{money.format(agent.costThisMonthUsd)}</dd>
              </>
            )}
            {agent.budgetPerMonthUsd !== null && (
              <>
                <dt>{t("overview.budget")}</dt>
                <dd>{money.format(agent.budgetPerMonthUsd)}</dd>
              </>
            )}
          </dl>
          <p className="page__muted">
            {t("overview.budgetBySectors")}{" "}
            <AppLink className="app-link" route="sectors" params={{ workspaceId }}>
              {t("sectors.open")}
            </AppLink>
          </p>
        </Section>
      )}
      <Section title={t("overview.forYou")}>
        {agent.queuedApprovals > 0 && (
          <AppLink className="app-link" route="decisions" params={{ workspaceId }}>
            {t("overview.approvals", { count: agent.queuedApprovals })}
          </AppLink>
        )}
        {inbox.isPending ? (
          <PartLoading />
        ) : inbox.isError ? (
          <PartError
            title={t("overview.forYouFailed")}
            error={inbox.error}
            onRetry={() => void inbox.refetch()}
          />
        ) : inbox.data.waiting.length === 0 && inbox.data.recent.length === 0 ? (
          <p className="page__muted">{t("overview.forYouEmpty")}</p>
        ) : (
          <ul className="agent-plain" aria-label={t("overview.forYou")}>
            {inbox.data.waiting.map((item) => (
              <li key={item.id}>
                <Chip>{t(`waiting.${item.kind}`)}</Chip> {item.title}
              </li>
            ))}
            {inbox.data.recent.map((item) => (
              <li key={item.runId}>
                <StatusBadge status={RUN_BADGE[item.status]} label={t(`run.${item.status}`)} /> {item.what}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
