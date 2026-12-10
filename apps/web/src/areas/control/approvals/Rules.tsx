// The "always allow" rules the person answers for, closing the approvals page: a group of switches,
// one per rule, each on while it lasts. The server lists only those rules, the same ones it lets them
// revoke; switching one off asks to confirm and revokes it, and the agent asks a person again.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { ApprovalRule } from "@vanr/contract";
import { Button, ConfirmDialog, ErrorState, Group, GroupLabel, Skeleton, SwitchRow } from "@vanr/ui";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { ruleText, shortDateTime } from "../format.ts";
import { type Directory, useOutcome } from "../shared.tsx";

export function RulesGroup({ workspaceId, directory }: { workspaceId: string; directory: Directory }) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const rules = useApiQuery("listApprovalRules", { workspaceId });
  if (rules.isSuccess && rules.data.length > 0)
    return (
      <Group label={t("rules.title")}>
        {rules.data.map((rule) => (
          <RuleRow key={rule.id} workspaceId={workspaceId} rule={rule} directory={directory} />
        ))}
      </Group>
    );
  return (
    <>
      <GroupLabel>{t("rules.title")}</GroupLabel>
      {rules.isPending ? (
        <div aria-busy="true">
          <span className="vr-visually-hidden" role="status">
            {common("state.loading")}
          </span>
          <Skeleton />
        </div>
      ) : rules.isError ? (
        <ErrorState
          title={t("rules.failed")}
          description={describe(rules.error)}
          action={<Button onClick={() => void rules.refetch()}>{common("action.retry")}</Button>}
        />
      ) : (
        <p className="control-empty">{t("rules.empty")}</p>
      )}
    </>
  );
}

function RuleRow({
  workspaceId,
  rule,
  directory,
}: {
  workspaceId: string;
  rule: ApprovalRule;
  directory: Directory;
}) {
  const t = useMessages("control");
  const lookup = useLookup("control");
  const common = useMessages("common");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const [confirming, setConfirming] = useState(false);
  const revoke = useApiMutation("deleteApprovalRule", {
    invalidates: () => [{ method: "listApprovalRules", args: { workspaceId } }],
  });
  const agent = directory.agentName(rule.agentId);
  const text = ruleText(rule.tool, rule.label, lookup);
  const used = rule.uses === 0 ? t("rules.unused") : t("rules.uses", { count: rule.uses });
  return (
    <>
      <SwitchRow
        title={text}
        detail={t("rules.detail", { used, when: shortDateTime(rule.expiresAt, locale) })}
        checked={!revoke.isSuccess}
        disabled={revoke.isPending}
        onCheckedChange={(on) => !on && setConfirming(true)}
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("rules.confirmTitle")}
        description={t("rules.confirmBody", { agent, rule: text })}
        confirmLabel={t("rules.revoke")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={revoke.isPending}
        onConfirm={() =>
          revoke.mutate(
            { workspaceId, approvalRuleId: rule.id },
            {
              onSuccess: () => {
                setConfirming(false);
                outcome.done(t("rules.revoked"));
              },
              onError: (error) => outcome.failed(error),
            },
          )
        }
      />
    </>
  );
}
