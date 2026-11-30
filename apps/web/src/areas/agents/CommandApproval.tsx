// When the agent's commands and file writes wait for a person, apart from the sandbox: the mode (Manual, Auto,
// Skip) and the prefix rules. Whoever edits the agent changes them; changes wait until saved. And, for an agent on
// the cloud environment, the minutes it used and its own month's budget.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail } from "@vanr/contract";
import {
  type AgentCommandPolicy,
  COMMAND_APPROVAL_MODES,
  COMMAND_RULE_ACTIONS,
  COMMAND_RULE_KINDS,
  COMMAND_RULES_MAX,
  type CommandApprovalMode,
  type CommandRule,
  type CommandRuleAction,
  type CommandRuleKind,
} from "@vanr/contract";
import { Button, Callout, Chip, Field, Input, Radio, RadioGroup, Select, SelectItem } from "@vanr/ui";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };
/** `screen`: the agent is on the cloud with screen control on, which only the mode governs. */
type ApprovalProps = Props & { screen: boolean };

const pick = <T extends string>(all: readonly T[], value: string, fallback: T): T =>
  all.find((each) => each === value) ?? fallback;

export function CommandApproval(props: ApprovalProps) {
  const t = useMessages("agents");
  const policy = useApiQuery("getAgentCommandPolicy", {
    workspaceId: props.workspaceId,
    agentId: props.agent.id,
  });
  return (
    <Section title={t("approval.title")} help={t("approval.help")}>
      {policy.isPending ? (
        <PartLoading />
      ) : policy.isError ? (
        <PartError title={t("approval.failed")} error={policy.error} onRetry={() => void policy.refetch()} />
      ) : (
        // A save brings a new `updatedAt`: the form starts over from what the server kept.
        <ApprovalForm key={policy.data.updatedAt ?? "default"} saved={policy.data} {...props} />
      )}
    </Section>
  );
}

function ApprovalForm({
  saved,
  agent,
  workspaceId,
  rights,
  screen,
}: ApprovalProps & { saved: AgentCommandPolicy }) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const save = useApiMutation("setAgentCommandPolicy", {
    invalidates: () => [{ method: "getAgentCommandPolicy" as const, args }],
  });
  const [mode, setMode] = useState<CommandApprovalMode>(saved.mode);
  const [rules, setRules] = useState<CommandRule[]>(saved.rules);
  const [kind, setKind] = useState<CommandRuleKind>("command");
  const [action, setAction] = useState<CommandRuleAction>("ask");
  const [typed, setTyped] = useState("");
  const editable = rights.editLook && !save.isPending;
  const prefix = typed.trim();
  const dirty = mode !== saved.mode || JSON.stringify(rules) !== JSON.stringify(saved.rules);
  const tooMany = rules.length > COMMAND_RULES_MAX;
  const name = agent.name;

  return (
    <div className="section-form">
      {saved.workspaceRequires && <Callout tone="info">{t("approval.workspaceRequires")}</Callout>}
      <RadioGroup
        value={mode}
        disabled={!editable}
        aria-label={t("approval.mode")}
        onValueChange={(next) => setMode(pick(COMMAND_APPROVAL_MODES, next, mode))}
      >
        {COMMAND_APPROVAL_MODES.map((each) => (
          <Radio
            key={each}
            value={each}
            label={t(`approval.mode.${each}`)}
            hint={t(`approval.modeHint.${each}`, { name })}
          />
        ))}
      </RadioGroup>
      {mode === "skip" && <Callout tone="warning">{t("approval.skipWarning", { name })}</Callout>}
      {mode === "auto" && (saved.sandbox === "off" || saved.sandbox === "unavailable") && (
        <Callout tone="warning">
          {t(saved.sandbox === "off" ? "approval.noSandbox" : "approval.sandboxUnavailable")}
        </Callout>
      )}
      <p className="page__muted">{t(screen ? "approval.deleteAlwaysScreen" : "approval.deleteAlways")}</p>
      {rules.length === 0 ? (
        <p className="page__muted">{t("approval.noRules")}</p>
      ) : (
        <ul className="agent-plain" aria-label={t("approval.rules")}>
          {rules.map((rule) => (
            <li key={`${rule.kind}:${rule.prefix}`} className="access-rule">
              <code>{rule.prefix}</code>
              <Chip>{t(`approval.kind.${rule.kind}`)}</Chip>
              <Chip>{t(`approval.action.${rule.action}`)}</Chip>
              {editable && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 size={16} />}
                  aria-label={t("approval.removeRule", { prefix: rule.prefix })}
                  onClick={() => setRules(rules.filter((each) => each !== rule))}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {tooMany && (
        <p className="agent-error" role="alert">
          {t("approval.tooMany", { max: COMMAND_RULES_MAX })}
        </p>
      )}
      {editable && (
        <div className="access-add">
          <Field label={t("approval.ruleKind")}>
            <Select value={kind} onValueChange={(next) => setKind(pick(COMMAND_RULE_KINDS, next, kind))}>
              {COMMAND_RULE_KINDS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`approval.kind.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Field label={t("approval.prefix")} hint={t(`approval.prefixHint.${kind}`)}>
            <Input mono value={typed} spellCheck={false} onChange={(event) => setTyped(event.target.value)} />
          </Field>
          <Field label={t("approval.ruleAction")}>
            <Select
              value={action}
              onValueChange={(next) => setAction(pick(COMMAND_RULE_ACTIONS, next, action))}
            >
              {COMMAND_RULE_ACTIONS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`approval.action.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Button
            disabled={prefix === ""}
            onClick={() => {
              // The same start of a command (or folder) takes the new action.
              setRules([
                ...rules.filter((each) => !(each.kind === kind && each.prefix === prefix)),
                { kind, prefix, action },
              ]);
              setTyped("");
            }}
          >
            {t("approval.addRule")}
          </Button>
        </div>
      )}
      {rights.editLook && dirty && (
        <div className="section-form__actions">
          <Button
            variant="ghost"
            onClick={() => {
              setMode(saved.mode);
              setRules(saved.rules);
            }}
          >
            {t("instructions.discard")}
          </Button>
          <Button
            variant="primary"
            disabled={tooMany}
            loading={save.isPending}
            onClick={() =>
              save.mutate(
                { ...args, body: { mode, rules } },
                { onSuccess: () => outcome.done(t("approval.saved")), onError: outcome.failed },
              )
            }
          >
            {t("approval.save")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** The minutes an agent's cloud environment used, and its own budget for the month. */
export function CloudUsage({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const args = { workspaceId, agentId: agent.id };
  const usage = useApiQuery("getAgentCloudUsage", args);
  if (usage.isPending) return <PartLoading />;
  if (usage.isError)
    return <PartError title={t("cloud.failed")} error={usage.error} onRetry={() => void usage.refetch()} />;
  const u = usage.data;
  return (
    <div className="section-form">
      <p role="status">
        {t(`cloud.state.${u.state}`)}{" "}
        <span className="page__muted">{t("cloud.idle", { minutes: u.idleMinutes })}</span>
      </p>
      <ul className="agent-plain">
        <li>{t("cloud.month", { used: u.usedMonthMinutes, max: u.monthlyMinutes })}</li>
        <li>{t("cloud.today", { used: u.usedTodayMinutes, max: u.dailyMinutes })}</li>
      </ul>
      {rights.editLook && (
        <BudgetForm key={u.agentMonthlyMinutes ?? "default"} saved={u.agentMonthlyMinutes} args={args} />
      )}
    </div>
  );
}

function BudgetForm({
  saved,
  args,
}: {
  saved: number | null;
  args: { workspaceId: string; agentId: string };
}) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const save = useApiMutation("setAgentCloudBudget", {
    invalidates: () => [{ method: "getAgentCloudUsage" as const, args }],
  });
  const [typed, setTyped] = useState(saved === null ? "" : String(saved));
  const value = typed.trim() === "" ? null : Number(typed);
  const wrong = value !== null && !(Number.isInteger(value) && value >= 0 && value <= 44_640);
  return (
    <div className="access-add">
      <Field
        label={t("cloud.budget")}
        hint={t("cloud.budgetHint")}
        error={wrong ? t("cloud.budgetWrong") : undefined}
      >
        <Input inputMode="numeric" value={typed} onChange={(event) => setTyped(event.target.value)} />
      </Field>
      <Button
        disabled={wrong || value === saved}
        loading={save.isPending}
        onClick={() =>
          save.mutate(
            { ...args, body: { monthlyMinutes: value } },
            { onSuccess: () => outcome.done(t("cloud.budgetSaved")), onError: outcome.failed },
          )
        }
      >
        {t("cloud.budgetSave")}
      </Button>
    </div>
  );
}
