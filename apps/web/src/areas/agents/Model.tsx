// The model Vanr calls to answer for the agent. Whoever manages agents picks it among the models the
// workspace's key runs. A harness on a runner (Claude Code, Codex) would bill the pairer's personal plan,
// which the shared Principal Agent never uses (S3), so a pick always goes to the model harness.
import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import { type AgentDetail, can } from "@vanr/contract";
import { Field, Select, SelectItem } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

const DEFAULT_CREDENTIAL = "__default__";

export function Model({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const client = useVanrClient();
  const args = { workspaceId, agentId: agent.id };
  const onModel = agent.harness.kind === "model";
  const showCredential = can(rights.role, "manage_credentials") && rights.editAll && onModel;
  const [switching, setSwitching] = useState(false);

  const runtime = useApiQuery("getAgentRuntime", args);
  const credentials = useApiQuery("listCredentials", { workspaceId }, { enabled: showCredential });

  const refetchAgent = () => [
    { method: "getAgentRuntime" as const, args },
    { method: "getAgent" as const, args },
    { method: "getPrincipalAgent" as const, args: { workspaceId } },
    { method: "listAgents" as const, args: { workspaceId } },
  ];

  const save = useApiMutation("setAgentRuntime", {
    invalidates: refetchAgent,
    onSuccess: () => outcome.done(t("model.saved")),
    onError: outcome.failed,
  });

  const patchAgent = useApiMutation("updateAgent", {
    invalidates: refetchAgent,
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
  const currentHarness = onModel
    ? undefined
    : runtime.data.options.find((option) => option.kind === agent.harness.kind);
  const harnessProblem =
    currentHarness !== undefined && !currentHarness.available && currentHarness.reason !== null
      ? t(`harness.reason.${currentHarness.reason}`, { harness: t(`harness.kind.${agent.harness.kind}`) })
      : undefined;
  // An agent made before the Principal Agent may still answer through Claude Code or Codex on a runner. Its label
  // then names the runner's model, not one of these: nothing shows as picked, so any pick brings it back here.
  const stale = onModel && !runs.some((model) => model.value === agent.model);
  const activeCredentials = (credentials.data ?? []).filter((cred) => cred.revokedAt === null);
  const staleCredential =
    agent.credentialId !== null && !activeCredentials.some((cred) => cred.id === agent.credentialId);
  const busy = save.isPending || patchAgent.isPending || switching;

  const handleCredentialChange = async (value: string) => {
    const nextCredentialId = value === DEFAULT_CREDENTIAL ? null : value;
    if (nextCredentialId === agent.credentialId || busy) return;
    setSwitching(true);
    try {
      const response = await client.api.listModels({
        query: { workspaceId, ...(nextCredentialId !== null && { credentialId: nextCredentialId }) },
      });
      const available = response.models.filter((model) => model.available);
      let nextModel: string | undefined;
      if (nextCredentialId !== null) {
        if (available.some((model) => model.id === agent.model)) {
          nextModel = agent.model;
        } else if (
          response.defaultModel !== "" &&
          available.some((model) => model.id === response.defaultModel)
        ) {
          nextModel = response.defaultModel;
        } else {
          nextModel = available[0]?.id;
        }
      } else {
        nextModel = response.defaultModel !== "" ? response.defaultModel : available[0]?.id;
      }
      if (!nextModel) {
        outcome.failed(new Error(t("model.credentialNoModels")));
        return;
      }
      await patchAgent.mutateAsync({
        ...args,
        body: { credentialId: nextCredentialId, model: nextModel },
      });
      outcome.done(t("model.saved"));
    } catch (error) {
      outcome.failed(error);
    } finally {
      setSwitching(false);
    }
  };

  return (
    <Section title={t("model.title")} help={t("model.help")}>
      <div className="section-form">
        {showCredential && (
          <Field label={t("model.credential")} hint={t("model.credentialHint")}>
            <Select
              value={agent.credentialId ?? DEFAULT_CREDENTIAL}
              disabled={busy || credentials.isPending}
              onValueChange={(value) => void handleCredentialChange(value)}
            >
              <SelectItem value={DEFAULT_CREDENTIAL}>{t("model.credentialDefault")}</SelectItem>
              {staleCredential && agent.credentialId !== null && (
                <SelectItem value={agent.credentialId} disabled>
                  {agent.credentialId}
                </SelectItem>
              )}
              {activeCredentials.map((cred) => (
                <SelectItem key={cred.id} value={cred.id}>
                  {cred.label} ({t(`provider.name.${cred.provider}`)})
                </SelectItem>
              ))}
            </Select>
          </Field>
        )}
        <Field
          label={t("model.field")}
          hint={
            onModel ? undefined : t("model.onRunner", { harness: t(`harness.kind.${agent.harness.kind}`) })
          }
        >
          <Select
            value={onModel ? agent.model : ""}
            placeholder={t("model.pick")}
            disabled={!rights.editAll || busy}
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
        {harnessProblem !== undefined && <p className="page__muted">{harnessProblem}</p>}
        {agent.testModel && <p className="page__muted">{t("model.testModel")}</p>}
        {!rights.editAll && <p className="page__muted">{t("model.adminOnly")}</p>}
      </div>
    </Section>
  );
}
