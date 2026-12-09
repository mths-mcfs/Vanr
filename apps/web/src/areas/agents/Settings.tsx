// The agent's name, role and face, then its owner and who may talk to it. Whoever manages agents changes all of it; the owner
// changes only the appearance and the audience (the server's rule, so the save sends nothing else for them).
// The workspace has one Principal Agent for good: no one names another or archives it here. Its budget and
// operational connectors are not here either: the sectors own them. An archived agent is read-only.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentAppearance, AgentAudience, AgentDetail, AgentRole } from "@vanr/contract";
import { Button, Field, Input, Select, SelectItem, sameLook } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { AppearanceFields, AudienceFields } from "./fields.tsx";
import { type AgentRights, NAME_MAX, PartError, ROLES, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

type Save = ReturnType<typeof useApiMutation<"updateAgent">>;

export function Settings(props: Props) {
  const { agent, workspaceId } = props;
  const t = useMessages("agents");
  const outcome = useOutcome();
  // Here, not in the form: the saved agent comes back and starts the form over before the agent list's refetch
  // ends, and the save's pending state and its toast outlive that.
  const save = useApiMutation("updateAgent", {
    invalidates: () => [
      { method: "getAgent" as const, args: { workspaceId, agentId: agent.id } },
      { method: "listAgents" as const, args: { workspaceId } },
    ],
    onSuccess: () => outcome.done(t("settings.saved")),
    onError: outcome.failed,
  });
  return (
    <Form
      key={JSON.stringify([agent.name, agent.role, agent.ownerUserId, agent.appearance, agent.audience])}
      {...props}
      save={save}
    />
  );
}

function Form({ agent, workspaceId, rights, save }: Props & { save: Save }) {
  const t = useMessages("agents");
  const members = useApiQuery("listMembers", { workspaceId });
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState<AgentRole>(agent.role);
  const [owner, setOwner] = useState(agent.ownerUserId);
  const [appearance, setAppearance] = useState<AgentAppearance>(agent.appearance);
  const [audience, setAudience] = useState<AgentAudience>(agent.audience);
  const missingPeople = audience.mode === "people" && audience.userIds.length === 0;
  const valid = name.trim() !== "" && !missingPeople;
  // The stored look comes back with its keys in another order, and an older agent has fewer parts:
  // compared part by part, picking the saved look again leaves nothing to save.
  const dirty =
    name.trim() !== agent.name ||
    role !== agent.role ||
    owner !== agent.ownerUserId ||
    (rights.editScope && JSON.stringify(audience) !== JSON.stringify(agent.audience)) ||
    !sameLook(appearance, agent.appearance);

  return (
    <form
      className="agent-form"
      aria-label={t("settings.title")}
      onSubmit={(event) => {
        event.preventDefault();
        // A read-only form (another person's agent, an archived one) sends nothing, Enter included.
        if (!valid || !rights.editLook) return;
        save.mutate({
          workspaceId,
          agentId: agent.id,
          body: rights.editAll
            ? { name: name.trim(), role, ownerUserId: owner, appearance, audience }
            : rights.editScope
              ? { appearance, audience }
              : { appearance },
        });
      }}
    >
      <Section title={t("settings.title")} help={rights.editAll ? undefined : t("settings.ownerOnly")}>
        <Field label={t("field.name")} hint={t("settings.handle", { handle: agent.handle })}>
          <Input
            value={name}
            maxLength={NAME_MAX}
            readOnly={!rights.editAll || save.isPending}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label={t("card.role")}>
          <Select
            value={role}
            disabled={!rights.editAll || save.isPending}
            onValueChange={(next) => setRole(ROLES.find((option) => option === next) ?? role)}
          >
            {ROLES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`role.${option}`)}
              </SelectItem>
            ))}
          </Select>
        </Field>
        <AppearanceFields
          value={appearance}
          onChange={setAppearance}
          disabled={!rights.editLook || save.isPending}
        />
      </Section>
      <Section title={t("audience.title")}>
        {members.isError ? (
          <PartError
            title={t("new.membersFailed")}
            error={members.error}
            onRetry={() => void members.refetch()}
          />
        ) : (
          <>
            <Field label={t("field.owner")}>
              <Select
                value={owner}
                disabled={!rights.editAll || members.isPending || save.isPending}
                onValueChange={setOwner}
              >
                {(members.data ?? []).map((member) => (
                  <SelectItem key={member.userId} value={member.userId}>
                    {member.name}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <AudienceFields
              value={audience}
              onChange={setAudience}
              people={members.data ?? []}
              disabled={!rights.editScope || save.isPending}
            />
          </>
        )}
      </Section>
      {rights.editLook && (
        <div className="section-form__actions">
          {dirty && <span className="page__muted">{t("settings.unsaved")}</span>}
          <Button type="submit" variant="primary" disabled={!valid} loading={save.isPending}>
            {t("settings.save")}
          </Button>
        </div>
      )}
    </form>
  );
}
