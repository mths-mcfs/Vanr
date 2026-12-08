// The agent's name, role, owner, appearance and audience, whether it is the workspace's Principal Agent,
// and archiving it. Whoever manages agents changes all of it; the owner changes only the appearance and
// the audience (the server's rule, so the save sends nothing else for them). Naming the Principal Agent
// is a workspace setting, for whoever also configures the workspace. Its budget and operational
// connectors are not here: the sectors own them. An archived agent is read-only.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentAppearance, AgentAudience, AgentDetail, AgentRole } from "@vanr/contract";
import { Button, ConfirmDialog, Field, Input, Select, SelectItem, sameLook } from "@vanr/ui";
import { useRef, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { AppearanceFields, AudienceFields } from "./fields.tsx";
import { SectorLinks } from "./SectorLinks.tsx";
import { type AgentRights, NAME_MAX, PartError, ROLES, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

export function Settings(props: Props) {
  const t = useMessages("agents");
  const { agent } = props;
  return (
    <>
      <Form
        key={JSON.stringify([agent.name, agent.role, agent.ownerUserId, agent.appearance, agent.audience])}
        {...props}
      />
      <Principal {...props} />
      <Section title={t("sectors.title")}>
        <SectorLinks workspaceId={props.workspaceId} text={t("sectors.settings")} />
      </Section>
      {props.rights.manage && agent.archivedAt === null && <Archive {...props} />}
    </>
  );
}

function Form({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const members = useApiQuery("listMembers", { workspaceId });
  const save = useApiMutation("updateAgent", {
    invalidates: () => [
      { method: "getAgent" as const, args: { workspaceId, agentId: agent.id } },
      { method: "getTeam" as const, args: { workspaceId } },
      { method: "listAgents" as const, args: { workspaceId } },
    ],
  });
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
    <Section title={t("settings.title")} help={rights.editAll ? undefined : t("settings.ownerOnly")}>
      <form
        className="section-form"
        aria-label={t("settings.title")}
        onSubmit={(event) => {
          event.preventDefault();
          // A read-only form (another person's agent, an archived one) sends nothing, Enter included.
          if (!valid || !rights.editLook) return;
          save.mutate(
            {
              workspaceId,
              agentId: agent.id,
              body: rights.editAll
                ? { name: name.trim(), role, ownerUserId: owner, appearance, audience }
                : rights.editScope
                  ? { appearance, audience }
                  : { appearance },
            },
            { onSuccess: () => outcome.done(t("settings.saved")), onError: outcome.failed },
          );
        }}
      >
        <Field label={t("field.name")}>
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
        <AppearanceFields
          value={appearance}
          onChange={setAppearance}
          disabled={!rights.editLook || save.isPending}
        />
        {rights.editLook && (
          <div className="section-form__actions">
            {dirty && <span className="page__muted">{t("settings.unsaved")}</span>}
            <Button type="submit" variant="primary" disabled={!valid} loading={save.isPending}>
              {t("settings.save")}
            </Button>
          </div>
        )}
      </form>
    </Section>
  );
}

/**
 * Whether this agent is the workspace's Principal Agent, the one that coordinates across sectors. Whoever
 * names it (see `principal` in useAgentRights) gives it the role or takes it away; the server moves the role
 * off any other agent in the same change. Everyone else only reads it, and only when it holds the role.
 */
function Principal({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const primary = agent.isPrimary === true;
  const change = rights.principal && agent.archivedAt === null;
  const agents = useApiQuery("listAgents", { workspaceId }, { enabled: change });
  const otherPrincipal = (agents.data ?? []).find(
    (other) => other.isPrimary === true && other.id !== agent.id,
  );
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const setDialogOpen = (next: boolean) => {
    openRef.current = next;
    setOpen(next);
  };
  const [dialog, setDialog] = useState<{
    naming: boolean;
    replacingName: string | null;
  }>({ naming: !primary, replacingName: null });
  const save = useApiMutation("updateAgent", {
    invalidates: () => [
      { method: "getAgent" as const, args: { workspaceId } },
      { method: "getTeam" as const, args: { workspaceId } },
      { method: "listAgents" as const, args: { workspaceId } },
    ],
  });
  if (!primary && !change) return null;
  const naming = !primary;
  const waitingForAgents = naming && agents.isPending;
  return (
    <Section title={t("principal.title")} help={t(primary ? "principal.isThis" : "principal.makeHelp")}>
      {change && (
        <div>
          <Button
            variant={naming ? "primary" : "secondary"}
            loading={waitingForAgents}
            onClick={() => {
              if (waitingForAgents) return;
              setDialog({
                naming,
                replacingName: naming ? (otherPrincipal?.name ?? null) : null,
              });
              setDialogOpen(true);
            }}
          >
            {t(naming ? "principal.make" : "principal.unset", { name: agent.name })}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setDialogOpen(false);
        }}
        tone={dialog.naming ? "default" : "danger"}
        title={t(dialog.naming ? "principal.makeTitle" : "principal.unsetTitle", { name: agent.name })}
        description={
          dialog.naming
            ? dialog.replacingName !== null
              ? t("principal.makeBodyReplace", { name: dialog.replacingName })
              : t("principal.makeBody")
            : t("principal.unsetBody")
        }
        confirmLabel={t(dialog.naming ? "principal.make" : "principal.unset", { name: agent.name })}
        cancelLabel={t("instructions.discard")}
        confirming={save.isPending}
        onConfirm={() => {
          if (!open || !openRef.current || save.isPending) return;
          const action = dialog;
          save.mutate(
            { workspaceId, agentId: agent.id, body: { isPrimary: action.naming } },
            {
              onSuccess: () => {
                setDialogOpen(false);
                outcome.done(
                  t(action.naming ? "principal.made" : "principal.unsetDone", { name: agent.name }),
                );
              },
              onError: (error) => {
                setDialogOpen(false);
                outcome.failed(error);
              },
            },
          );
        }}
      />
    </Section>
  );
}

function Archive({ agent, workspaceId }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const go = useGo();
  const [asking, setAsking] = useState(false);
  const archive = useApiMutation("deleteAgent", {
    invalidates: () => [
      { method: "getTeam" as const, args: { workspaceId } },
      { method: "listAgents" as const, args: { workspaceId } },
    ],
  });
  return (
    <Section title={t("settings.archive")} help={t("settings.archiveHelp")}>
      <div>
        <Button variant="danger" onClick={() => setAsking(true)}>
          {t("settings.archiveAction", { name: agent.name })}
        </Button>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        tone="danger"
        title={t("settings.archiveTitle", { name: agent.name })}
        description={t("settings.archiveBody", { handle: agent.handle })}
        confirmLabel={t("settings.archiveAction", { name: agent.name })}
        cancelLabel={t("instructions.discard")}
        confirming={archive.isPending}
        onConfirm={() =>
          archive.mutate(
            { workspaceId, agentId: agent.id },
            {
              onSuccess: () => {
                outcome.done(t("settings.archived", { name: agent.name }));
                void go("agents", { workspaceId });
              },
              onError: (error) => {
                setAsking(false);
                outcome.failed(error);
              },
            },
          )
        }
      />
    </Section>
  );
}
