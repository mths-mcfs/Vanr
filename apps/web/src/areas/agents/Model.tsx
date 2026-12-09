// The model Vanr calls to answer for the agent. Whoever manages agents picks it among the models the
// workspace's key runs. A harness on a runner (Claude Code, Codex) would bill the pairer's personal plan,
// which the shared Principal Agent never uses (S3), so a pick always goes to the model harness.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail } from "@vanr/contract";
import { Field, Select, SelectItem } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

export function Model({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const runtime = useApiQuery("getAgentRuntime", args);
  const save = useApiMutation("setAgentRuntime", {
    invalidates: () => [
      { method: "getAgentRuntime" as const, args },
      { method: "getAgent" as const, args },
    ],
    onSuccess: () => outcome.done(t("model.saved")),
    onError: outcome.failed,
  });
  if (runtime.isPending)
    return (
      <Section title={t("model.title")} help={t("model.help")}>
        <PartLoading />
      </Section>
    );
  if (runtime.isError)
    return (
      <Section title={t("model.title")} help={t("model.help")}>
        <PartError title={t("model.failed")} error={runtime.error} onRetry={() => void runtime.refetch()} />
      </Section>
    );
  // What the agent's key runs, nothing without one. A saved model left behind by a key change still shows.
  const runs = runtime.data.options.find((option) => option.kind === "model")?.models ?? [];
  // An agent made before the Principal Agent may still answer through Claude Code or Codex on a runner. Its label
  // then names the runner's model, not one of these: nothing shows as picked, so any pick brings it back here.
  const onModel = agent.harness.kind === "model";
  const stale = onModel && !runs.some((model) => model.value === agent.model);
  return (
    <Section title={t("model.title")} help={t("model.help")}>
      <div className="section-form">
        <Field
          label={t("model.field")}
          hint={
            onModel ? undefined : t("model.onRunner", { harness: t(`harness.kind.${agent.harness.kind}`) })
          }
        >
          <Select
            value={onModel ? agent.model : ""}
            placeholder={t("model.pick")}
            disabled={!rights.editAll || save.isPending}
            onValueChange={(model) => save.mutate({ ...args, body: { harness: "model", model } })}
          >
            {stale && (
              <SelectItem value={agent.model} disabled>
                {agent.harness.modelLabel ?? agent.model}
              </SelectItem>
            )}
            {runs.map((model) => (
              <SelectItem key={model.value} value={model.value}>
                {model.label}
              </SelectItem>
            ))}
          </Select>
        </Field>
        {agent.testModel && <p className="page__muted">{t("model.testModel")}</p>}
        {!rights.editAll && <p className="page__muted">{t("model.adminOnly")}</p>}
      </div>
    </Section>
  );
}
