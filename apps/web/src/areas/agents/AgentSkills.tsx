// The workspace's skills this agent may use, each one turned on or off. Whoever edits the agent changes
// them; everyone else sees which are on. The catalog itself is the skills page.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail } from "@vanr/contract";
import { Group, Row, SwitchRow } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, useOutcome } from "./shared.tsx";

export function AgentSkills({
  agent,
  workspaceId,
  rights,
}: {
  agent: AgentDetail;
  workspaceId: string;
  rights: AgentRights;
}) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const skills = useApiQuery("listAgentSkills", args);
  const set = useApiMutation("setAgentSkills", {
    invalidates: () => [{ method: "listAgentSkills" as const, args }],
  });
  const catalog = (
    <Row
      kind="property"
      title={skills.data?.length === 0 ? t("agentSkills.empty") : t("skills.open")}
      link={<AppLink route="skills" params={{ workspaceId }} />}
    />
  );
  if (skills.isPending) return <PartLoading />;
  if (skills.isError)
    return (
      <PartError title={t("agentSkills.failed")} error={skills.error} onRetry={() => void skills.refetch()} />
    );
  return (
    <Group label={t("agentSkills.title")}>
      {skills.data.map((skill) => (
        <SwitchRow
          key={skill.id}
          title={skill.name}
          detail={skill.description}
          checked={skill.enabled}
          disabled={!rights.editLook || set.isPending}
          onCheckedChange={(enabled) =>
            set.mutate(
              { ...args, body: { skills: [{ id: skill.id, enabled }] } },
              {
                onSuccess: () =>
                  outcome.done(t(enabled ? "agentSkills.on" : "agentSkills.off", { name: skill.name })),
                onError: outcome.failed,
              },
            )
          }
        />
      ))}
      {catalog}
    </Group>
  );
}
