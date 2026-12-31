import {
  COMMAND_APPROVAL_MODES,
  COMMAND_RULE_ACTIONS,
  COMMAND_RULE_KINDS,
  COMMAND_RULES_MAX,
  type CommandApprovalMode,
  type CommandRule,
  type CommandRuleAction,
  type CommandRuleKind,
  type SectorPolicy,
} from "@vanr/contract";
import { MAX_SECTOR_SECRETS } from "@vanr/core/runner-protocol";
import {
  Button,
  Callout,
  Field,
  Group,
  GroupActions,
  Input,
  Select,
  SelectItem,
  Switch,
  Textarea,
  useToast,
} from "@vanr/ui";
import { Trash2 } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { SectorTabProps } from "./access.ts";

const UNSET = "__unset__";
const COMMAND_PREFIX_MAX = 300;
const SECRET_NAME_MAX = 200;

type CommandModeChoice = typeof UNSET | CommandApprovalMode;

type PolicyDraft = {
  requireSandbox?: boolean;
  commandMode?: CommandModeChoice;
  rules?: CommandRule[];
  secretText?: string;
};

type SecretListResult =
  | { ok: true; value: string[] }
  | { ok: false; reason: "tooLong" | "tooMany" | "duplicate"; name?: string };

const pick = <T extends string>(all: readonly T[], value: string, fallback: T): T =>
  all.find((each) => each === value) ?? fallback;

function parseSecretAllowlist(text: string): SecretListResult {
  const value: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const name = raw.trim();
    if (name === "") continue;
    if (name.length > SECRET_NAME_MAX) return { ok: false, reason: "tooLong", name };
    if (seen.has(name)) return { ok: false, reason: "duplicate", name };
    seen.add(name);
    value.push(name);
  }
  if (value.length > MAX_SECTOR_SECRETS) return { ok: false, reason: "tooMany" };
  return { ok: true, value };
}

function sameRules(a: readonly CommandRule[], b: readonly CommandRule[]): boolean {
  return (
    a.length === b.length &&
    a.every((rule, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        rule.kind === other.kind &&
        rule.prefix === other.prefix &&
        rule.action === other.action
      );
    })
  );
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

export function SectorPolicyForm({
  sector,
  onSavePolicy,
}: SectorTabProps & {
  onSavePolicy: (merge: (current: SectorPolicy) => SectorPolicy) => Promise<void>;
}) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  const [draft, setDraft] = useState<PolicyDraft>({});
  const [ruleKind, setRuleKind] = useState<CommandRuleKind>("command");
  const [ruleAction, setRuleAction] = useState<CommandRuleAction>("ask");
  const [typedPrefix, setTypedPrefix] = useState("");
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const inFlightRef = useRef(false);

  const savedRequireSandbox = sector.policy.requireSandbox === true;
  const savedCommandMode: CommandModeChoice = sector.policy.commands?.mode ?? UNSET;
  const savedRules = sector.policy.commands?.rules ?? [];
  const savedSecrets = sector.policy.secretAllowlist ?? [];
  const savedSecretText = savedSecrets.join("\n");

  const requireSandbox = draft.requireSandbox ?? savedRequireSandbox;
  const commandMode = draft.commandMode ?? savedCommandMode;
  const rules = draft.rules ?? savedRules;
  const secretText = draft.secretText ?? savedSecretText;

  const prefix = typedPrefix.trim();
  const prefixTooLong = prefix.length > COMMAND_PREFIX_MAX;
  const prefixHasControl = /[\n\r\0]/.test(prefix);
  const duplicateRule =
    prefix !== "" && rules.some((each) => each.kind === ruleKind && each.prefix === prefix);
  const rulesFull = rules.length >= COMMAND_RULES_MAX;
  const tooManyRules = rules.length > COMMAND_RULES_MAX;
  const ruleInputError = prefixTooLong
    ? t("policy.commands.prefixTooLong", { max: COMMAND_PREFIX_MAX })
    : prefixHasControl
      ? t("policy.commands.singleLine")
      : duplicateRule
        ? t("policy.commands.duplicate")
        : undefined;
  const canAddRule =
    prefix !== "" && !prefixTooLong && !prefixHasControl && !duplicateRule && !rulesFull && !pending;

  const secrets = parseSecretAllowlist(secretText);
  const secretError = secrets.ok
    ? undefined
    : secrets.reason === "tooLong"
      ? t("policy.secrets.tooLong", { max: SECRET_NAME_MAX })
      : secrets.reason === "duplicate"
        ? t("policy.secrets.duplicate", { name: secrets.name ?? "" })
        : t("policy.secrets.tooMany", { max: MAX_SECTOR_SECRETS });

  const sandboxChanged = requireSandbox !== savedRequireSandbox;
  const rulesChanged = commandMode !== UNSET && !sameRules(rules, savedRules);
  const commandsChanged = commandMode !== savedCommandMode || rulesChanged;
  const secretsChanged = secrets.ok && !sameStrings(secrets.value, savedSecrets);
  const changed = sandboxChanged || commandsChanged || secretsChanged;
  const hasPendingRule = commandMode !== UNSET && prefix !== "";
  const ready =
    secrets.ok && !(commandMode !== UNSET && tooManyRules) && !hasPendingRule && changed && !pending;

  const addRule = () => {
    if (!canAddRule) return;
    setDraft((was) => ({
      ...was,
      rules: [...(was.rules ?? savedRules), { kind: ruleKind, prefix, action: ruleAction }],
    }));
    setTypedPrefix("");
  };

  const removeRule = (index: number) =>
    setDraft((was) => ({
      ...was,
      rules: (was.rules ?? savedRules).filter((_, i) => i !== index),
    }));

  const onPrefixKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addRule();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !secrets.ok || inFlightRef.current) return;
    inFlightRef.current = true;
    setPending(true);
    setSaveError(null);
    const executionFields: SectorPolicy = {
      ...(commandMode !== UNSET && { commands: { mode: commandMode, rules } }),
      ...(requireSandbox && { requireSandbox: true }),
      ...(secrets.value.length > 0 && { secretAllowlist: secrets.value }),
    };
    try {
      await onSavePolicy((current) => ({
        ...(current.browser !== undefined && { browser: current.browser }),
        ...executionFields,
      }));
      setDraft({});
      setTypedPrefix("");
      toast.push({ tone: "success", title: t("policy.saved") });
    } catch (error) {
      setSaveError(error);
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  };

  return (
    <form aria-label={t("policy.title")} onSubmit={(event) => void submit(event)}>
      <Group label={t("policy.title")}>
        <div className="sector-fields">
          <p className="sector-fields__note">{t("policy.intro")}</p>
          <Switch
            checked={requireSandbox}
            disabled={pending}
            label={t("policy.requireSandbox")}
            hint={t("policy.requireSandbox.hint")}
            onCheckedChange={(checked) => setDraft((was) => ({ ...was, requireSandbox: checked }))}
          />
          <Field label={t("policy.commands.mode")} hint={t("policy.commands.mode.hint")}>
            <Select
              value={commandMode}
              disabled={pending}
              onValueChange={(next) =>
                setDraft((was) => ({
                  ...was,
                  commandMode: next === UNSET ? UNSET : pick(COMMAND_APPROVAL_MODES, next, "manual"),
                }))
              }
            >
              <SelectItem value={UNSET}>{t("policy.commands.mode.default")}</SelectItem>
              {COMMAND_APPROVAL_MODES.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`policy.commands.mode.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          {commandMode === UNSET && savedRules.length > 0 && (
            <Callout tone="warning">
              {t("policy.commands.removeOnDefault", { count: savedRules.length })}
            </Callout>
          )}
          {commandMode !== UNSET && (
            <>
              {rules.length === 0 ? (
                <p className="sector-fields__note">{t("policy.commands.empty")}</p>
              ) : (
                <ul className="sector-policy-rules" aria-label={t("policy.commands.rules")}>
                  {rules.map((rule, index) => (
                    <li key={`${rule.kind}:${rule.prefix}`} className="sector-policy-rule">
                      <code>{rule.prefix}</code>
                      <span className="sector-policy-rule__meta">
                        {t(`policy.commands.kind.${rule.kind}`)}
                      </span>
                      <span className="sector-policy-rule__meta">
                        {t(`policy.commands.action.${rule.action}`)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={pending}
                        icon={<Trash2 size={16} />}
                        aria-label={t("policy.commands.remove", { prefix: rule.prefix })}
                        onClick={() => removeRule(index)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {rulesFull && (
                <Callout tone={tooManyRules ? "danger" : "warning"}>
                  {t("policy.commands.tooMany", { max: COMMAND_RULES_MAX })}
                </Callout>
              )}
              <div className="sector-policy-add">
                <div className="sector-policy-add__fields">
                  <Field label={t("policy.commands.ruleKind")}>
                    <Select
                      value={ruleKind}
                      disabled={pending}
                      onValueChange={(next) => setRuleKind(pick(COMMAND_RULE_KINDS, next, ruleKind))}
                    >
                      {COMMAND_RULE_KINDS.map((each) => (
                        <SelectItem key={each} value={each}>
                          {t(`policy.commands.kind.${each}`)}
                        </SelectItem>
                      ))}
                    </Select>
                  </Field>
                  <Field
                    label={t("policy.commands.prefix")}
                    hint={t(`policy.commands.prefixHint.${ruleKind}`)}
                    {...(ruleInputError !== undefined && { error: ruleInputError })}
                  >
                    <Input
                      mono
                      value={typedPrefix}
                      spellCheck={false}
                      disabled={pending}
                      onChange={(event) => setTypedPrefix(event.target.value)}
                      onKeyDown={onPrefixKeyDown}
                    />
                  </Field>
                  <Field label={t("policy.commands.ruleAction")}>
                    <Select
                      value={ruleAction}
                      disabled={pending}
                      onValueChange={(next) => setRuleAction(pick(COMMAND_RULE_ACTIONS, next, ruleAction))}
                    >
                      {COMMAND_RULE_ACTIONS.map((each) => (
                        <SelectItem key={each} value={each}>
                          {t(`policy.commands.action.${each}`)}
                        </SelectItem>
                      ))}
                    </Select>
                  </Field>
                </div>
                <Button variant="quiet" type="button" disabled={!canAddRule} onClick={addRule}>
                  {t("policy.commands.add")}
                </Button>
              </div>
            </>
          )}
          <Field
            label={t("policy.secrets.label")}
            hint={t("policy.secrets.hint", { max: MAX_SECTOR_SECRETS, maxLength: SECRET_NAME_MAX })}
            {...(secretError !== undefined && { error: secretError })}
          >
            <Textarea
              mono
              rows={4}
              spellCheck={false}
              value={secretText}
              disabled={pending}
              placeholder={t("policy.secrets.placeholder")}
              onChange={(event) => setDraft((was) => ({ ...was, secretText: event.target.value }))}
            />
          </Field>
          {hasPendingRule && <Callout tone="warning">{t("policy.commands.pendingRule")}</Callout>}
          {saveError !== null && <Callout tone="danger">{describe(saveError)}</Callout>}
        </div>
        <GroupActions>
          <Button variant="primary" type="submit" disabled={!ready} loading={pending}>
            {t("policy.save")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}
