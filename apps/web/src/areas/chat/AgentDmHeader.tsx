// The top of a direct message with an agent, whichever address opened it: one group with its identity (its
// face, its name, what it does, and the way to its latest run), then a quiet line of who looks after it,
// what it runs on, what it remembers and what it reaches. Also the messages offered to begin with, picked
// by what that agent can do.
import { useApiQuery } from "@vanr/client/react";
import type { AgentAccess } from "@vanr/contract";
import { AgentSigil, Button, Group, IdentityRow, Tile } from "@vanr/ui";
import { useFrameLayout } from "../../frame/hooks.ts";
import { useLocale, useLookup, useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";
import { PAGE, useLiveRuns } from "./hooks.ts";

/** The areas an agent reads that are told by name; the rest are counted. */
const AREAS_NAMED = 3;
/** How many messages are offered to begin with. */
const STARTERS = 3;

/** The areas of the workspace the agent reads: changing one includes reading it. */
const areasRead = (access: AgentAccess) => [
  ...new Set(access.builtins.filter((each) => each.enabled).map((each) => each.scope.split(":")[0] ?? "")),
];

/** The first sentence of the agent's instructions: what it is for, in its owner's words. */
export function firstSentence(instructions: string): string {
  const [line = ""] = instructions.trim().split("\n");
  return /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
}

const useMemories = (workspaceId: string, agentId: string | undefined) =>
  useApiQuery(
    "listAgentMemories",
    { workspaceId, agentId: agentId ?? "" },
    { enabled: agentId !== undefined },
  ).data?.filter((memory) => !memory.archived);

const useAccess = (workspaceId: string, agentId: string | undefined) =>
  useApiQuery("getAgentAccess", { workspaceId, agentId: agentId ?? "" }, { enabled: agentId !== undefined })
    .data;

/** Messages to begin with in a direct message with an agent; none anywhere else. */
export function useStarters(workspaceId: string, agentId: string | undefined): string[] {
  const t = useMessages("chat");
  const remembers = (useMemories(workspaceId, agentId)?.length ?? 0) > 0;
  const access = useAccess(workspaceId, agentId);
  if (agentId === undefined) return [];
  const reads = access === undefined ? [] : areasRead(access);
  return [
    t("dm.start.help"),
    t("dm.start.doing"),
    ...(remembers ? [t("dm.start.memory")] : []),
    ...(reads.includes("wiki") ? [t("dm.start.wiki")] : []),
    ...(reads.includes("issues") ? [t("dm.start.issues")] : []),
  ].slice(0, STARTERS);
}

export function AgentDmHeader({ agentId }: { agentId: string }) {
  const t = useMessages("chat");
  const agents = useLookup("agents");
  const { locale } = useLocale();
  const { workspaceId, channelId, directory } = useConversation();
  const { openRunPanel } = useFrameLayout();
  const agent = useApiQuery("getAgent", { workspaceId, agentId }).data;
  const memories = useMemories(workspaceId, agentId);
  const access = useAccess(workspaceId, agentId);

  // The run going on here, else the last one of this conversation, else the agent's last the person may see.
  const going = useLiveRuns(workspaceId, channelId).runs.find((run) => run.endedAt === null);
  const past = useApiQuery("listRuns", { workspaceId, query: { agentId } }).data;
  // The list has the agent's newest runs anywhere, so a busy agent's run here may be missing from it: the
  // messages it wrote here name theirs. They are the page the history reads, so nothing more is asked.
  const messages = useApiQuery("listChannelMessages", {
    workspaceId,
    channelId,
    query: { limit: PAGE },
  }).data;
  const wrote = messages?.findLast(({ author, runId }) => author.id === agentId && runId !== null);
  const runId =
    going?.runId ??
    past?.find((run) => run.channelId === channelId)?.id ??
    wrote?.runId ??
    // Older messages behind a full page, and replies in threads, may name a run: only a conversation seen whole
    // has none.
    (messages !== undefined && messages.length < PAGE && messages.every((message) => message.replyCount === 0)
      ? past?.[0]?.id
      : undefined);

  const owner = directory.agentOwner(agentId);
  const facts: string[] = [];
  if (agent !== undefined) facts.push(agents(`role.${agent.role}`) ?? "");
  if (owner !== undefined) facts.push(t("dm.agentOwner", { name: directory.personName(owner) }));
  if (agent !== undefined) {
    // An agent on the API is described by its model alone; Claude Code and Codex by name, then model.
    const { kind, model } = agent.harness;
    const harness = agents(`harness.kind.${kind}`) ?? "";
    if (kind !== "model")
      facts.push(
        model === "" ? t("dm.agentHarnessOnly", { harness }) : t("dm.agentHarness", { harness, model }),
      );
    else if (model !== "") facts.push(t("dm.agentModel", { model }));
  }
  if (memories !== undefined)
    facts.push(memories.length === 0 ? t("dm.noMemory") : t("dm.memory", { count: memories.length }));
  if (access?.all === true) facts.push(t("dm.reachesAll"));
  else if (access !== undefined) {
    const names = areasRead(access).flatMap((area) => agents(`reach.area.${area}`) ?? []);
    const more = names.length - AREAS_NAMED;
    const areas = new Intl.ListFormat(locale, { type: "unit" }).format(names.slice(0, AREAS_NAMED));
    const connections = access.connectors.filter((each) => each.state !== "none").length;
    facts.push(
      names.length === 0
        ? t("dm.readsNothing")
        : more > 0
          ? t("dm.readsMore", { areas, count: more })
          : t("dm.reads", { areas }),
    );
    if (connections > 0) facts.push(t("dm.connections", { count: connections }));
  }
  const about =
    agent === undefined ? "" : firstSentence(agent.instructions) || (agents(`roleHint.${agent.role}`) ?? "");

  return (
    <header className="chat-agent">
      <Group>
        <IdentityRow
          tile={
            <Tile>
              <AgentSigil
                agentId={agentId}
                name=""
                size="lg"
                working={going !== undefined}
                aria-hidden="true"
              />
            </Tile>
          }
          name={directory.agentName(agentId)}
          nameAs="h1"
          description={about}
          trailing={
            runId === undefined ? null : (
              <Button size="sm" variant="quiet" onClick={() => openRunPanel(runId)}>
                {t("dm.viewRun")}
              </Button>
            )
          }
        />
        <ul className="chat-agent__facts" aria-label={t("dm.agentFacts")}>
          {facts
            .filter((fact) => fact !== "")
            .map((fact) => (
              <li key={fact}>{fact}</li>
            ))}
        </ul>
      </Group>
    </header>
  );
}
