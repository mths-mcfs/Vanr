// An agent's profile: who it is, then one tab at a time (the open tab is in the address, `?tab=`).
// Everyone in the workspace reads it; the controls of each tab follow what the server lets the person
// change (see useAgentRights).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentChannel, AgentDetail, ReplyMode } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Callout,
  Checkbox,
  Chip,
  Select,
  SelectItem,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@vanr/ui";
import { Crown, Send } from "lucide-react";
import { useRef } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useOutcome } from "../control/shared.tsx";
import { Access } from "./Access.tsx";
import { Activity } from "./Activity.tsx";
import { AgentSkills } from "./AgentSkills.tsx";
import { Environment } from "./Environment.tsx";
import { Harness } from "./Harness.tsx";
import { Instructions } from "./Instructions.tsx";
import { Lab } from "./Lab.tsx";
import { MemoryPanel } from "./Memory.tsx";
import { Settings } from "./Settings.tsx";
import { type AgentRights, PartError, PartLoading, RUN_BADGE, Section, useAgentRights } from "./shared.tsx";

export const TABS = [
  "overview",
  "instructions",
  "lab",
  "memory",
  "access",
  "environment",
  "harness",
  "skills",
  "activity",
  "settings",
] as const;
export type Tab = (typeof TABS)[number];
const TabSearch = z.object({ tab: z.enum(TABS).optional() });
const NO_TAB: z.infer<typeof TabSearch> = {};

export function ProfileScreen() {
  const { workspaceId, agentId } = useRouteParams("agent");
  // Another agent is another screen: nothing typed or picked for one carries over to the next.
  return <Profile key={`${workspaceId}/${agentId}`} workspaceId={workspaceId} agentId={agentId} />;
}

function Profile({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const t = useMessages("agents");
  const go = useGo();
  const tab: Tab = useSearch(TabSearch, NO_TAB).tab ?? "overview";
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
      <header className="agent-cover">
        <AgentSigil
          agentId={a.id}
          appearance={a.appearance}
          name=""
          aria-hidden="true"
          size="lg"
          working={a.busy}
        />
        <div className="agent-cover__text">
          <h1 className="page__title">{a.name}</h1>
          <p className="agent-cover__meta">
            <span className="agent-cover__handle">@{a.handle}</span>
            <span>{t(`role.${a.role}`)}</span>
            <HarnessLabel agent={a} />
            {a.isPrimary === true && (
              <Chip icon={<Crown size={14} aria-hidden="true" />}>{t("principal.badge")}</Chip>
            )}
            {a.busy && <Chip>{t("team.working")}</Chip>}
            {a.testModel && <Chip>{t("profile.testModel")}</Chip>}
          </p>
        </div>
        {a.reachable && !archived && (
          <Button
            variant="primary"
            icon={<Send size={16} />}
            onClick={() => void go("dmAgent", { workspaceId, agentId })}
          >
            {t("card.message", { name: a.name })}
          </Button>
        )}
      </header>
      {archived && <Callout tone="warning">{t("profile.archived")}</Callout>}
      {rights.editor && !archived && <PrivateDrafts workspaceId={workspaceId} agentId={a.id} />}
      <Tabs
        value={tab}
        onValueChange={(next) =>
          void go("agent", { workspaceId, agentId }, { search: { tab: next }, replace: true })
        }
      >
        <TabsList aria-label={t("profile.tabs")}>
          {TABS.map((name) => (
            <TabsTrigger key={name} value={name}>
              {t(`tab.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">
          <Overview agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="instructions">
          <Instructions agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="lab">
          <Lab agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="memory">
          <MemoryPanel agent={a} workspaceId={workspaceId} rights={rights} />
          <AppLink className="app-link" route="agentMemory" params={{ workspaceId, agentId }}>
            {t("memory.open")}
          </AppLink>
        </TabsContent>
        <TabsContent value="access">
          <Access agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="environment">
          <Environment agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="harness">
          <Harness agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="skills">
          <AgentSkills agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="activity">
          <Activity agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
        <TabsContent value="settings">
          <Settings agent={a} workspaceId={workspaceId} rights={rights} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** "Model · Claude Haiku 5.5", "Claude Code · on Studio Mac": what answers for the agent. */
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

const REPLY_MODES: readonly ReplyMode[] = ["mention", "auto", "silent"];

/**
 * When the agent speaks in one channel, and whether its answers there wait as the asker's private draft
 * (public channels only). The server replaces the whole list, so the others go back as they are.
 */
type ChannelChange = Partial<Pick<AgentChannel, "replyMode" | "draftFirst">>;

/**
 * The agent's channel modes, saved as one list. A change builds on the list as last saved (the profile may not
 * have reloaded yet), and every channel's controls wait while one is saving, so two changes can't undo each other.
 */
function useChannelModes(agent: AgentDetail, workspaceId: string) {
  const outcome = useOutcome();
  const save = useApiMutation("setAgentChannels", {
    invalidates: () => [{ method: "getAgent", args: { workspaceId, agentId: agent.id } }],
  });
  const saved = useRef<{ from: readonly AgentChannel[]; list: readonly AgentChannel[] } | null>(null);
  const list = saved.current?.from === agent.channels ? saved.current.list : agent.channels;
  const change = (channelId: string, next: ChannelChange) => {
    const from = agent.channels;
    const updated = list.map((each) => (each.id === channelId ? { ...each, ...next } : each));
    save.mutate(
      {
        workspaceId,
        agentId: agent.id,
        body: {
          channels: updated.map((each) => ({
            channelId: each.id,
            replyMode: each.replyMode,
            draftFirst: each.draftFirst,
          })),
        },
      },
      {
        onSuccess: () => {
          saved.current = { from, list: updated };
        },
        onError: (error) => outcome.failed(error),
      },
    );
  };
  return { list, change, busy: save.isPending };
}

function ChannelMode({
  channel,
  name,
  isPublic,
  busy,
  onChange,
}: {
  channel: AgentChannel;
  name: string;
  isPublic: boolean;
  busy: boolean;
  onChange: (next: ChannelChange) => void;
}) {
  const t = useMessages("agents");
  return (
    <span className="agent-channel-mode">
      <Select
        size="sm"
        aria-label={t("overview.modeIn", { channel: name })}
        value={channel.replyMode}
        disabled={busy}
        onValueChange={(value) => {
          const mode = REPLY_MODES.find((each) => each === value);
          if (mode !== undefined && mode !== channel.replyMode) onChange({ replyMode: mode });
        }}
      >
        {REPLY_MODES.map((mode) => (
          <SelectItem key={mode} value={mode}>
            {t(`overview.mode.${mode}`)}
          </SelectItem>
        ))}
      </Select>
      {isPublic && (
        <Checkbox
          label={t("overview.draftFirst")}
          checked={channel.draftFirst}
          disabled={busy}
          onCheckedChange={(checked) => onChange({ draftFirst: checked === true })}
        />
      )}
    </span>
  );
}

function Overview({
  agent,
  workspaceId,
  rights,
}: {
  agent: AgentDetail;
  workspaceId: string;
  rights: AgentRights;
}) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  // The month's runs and spend stay: they are what this agent did. Its budget is the sectors' to set.
  const channels = useApiQuery("listChannels", { workspaceId });
  const members = useApiQuery("listMembers", { workspaceId });
  const inbox = useApiQuery("getAgentInbox", { workspaceId, agentId: agent.id, query: { limit: 10 } });
  const names = new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));
  const publicIds = new Set(
    (channels.data ?? []).flatMap((channel) => (channel.visibility === "public" ? [channel.id] : [])),
  );
  const owner = members.data?.find((member) => member.userId === agent.ownerUserId)?.name;
  const modes = useChannelModes(agent, workspaceId);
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
      <Section title={t("overview.where")}>
        {agent.channels.length === 0 ? (
          <p className="page__muted">{t("overview.noChannels")}</p>
        ) : channels.isError ? (
          <PartError
            title={t("new.channelsFailed")}
            error={channels.error}
            onRetry={() => void channels.refetch()}
          />
        ) : (
          <ul className="agent-plain" aria-label={t("overview.where")}>
            {modes.list.map((channel) => {
              const name = names.get(channel.id);
              return (
                <li key={channel.id}>
                  {/* A private channel the person is not in has no name or link for them. */}
                  {name !== undefined ? (
                    <AppLink
                      className="app-link"
                      route="channel"
                      params={{ workspaceId, channelId: channel.id }}
                    >
                      #{name}
                    </AppLink>
                  ) : (
                    <span className="page__muted">
                      {channels.isPending ? "…" : t("overview.privateChannel")}
                    </span>
                  )}
                  {rights.editScope && name !== undefined ? (
                    <ChannelMode
                      channel={channel}
                      name={name}
                      isPublic={publicIds.has(channel.id)}
                      busy={modes.busy}
                      onChange={(next) => modes.change(channel.id, next)}
                    />
                  ) : (
                    <>
                      {channel.replyMode === "auto" && (
                        <span className="page__muted"> · {t("overview.autoAnswer")}</span>
                      )}
                      {channel.replyMode === "silent" && (
                        <span className="page__muted"> · {t("overview.silent")}</span>
                      )}
                      {channel.draftFirst && <span className="page__muted"> · {t("overview.drafts")}</span>}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="page__muted">{t("overview.owner", { name: owner ?? "…" })}</p>
      </Section>
      <Section title={t("overview.forYou")}>
        {agent.queuedApprovals > 0 && (
          <AppLink className="app-link" route="approvals" params={{ workspaceId }}>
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
