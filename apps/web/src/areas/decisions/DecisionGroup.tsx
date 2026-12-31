import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useVanrClient } from "@vanr/client/react";
import type { Approval, DecisionItem } from "@vanr/contract";
import { Button, Checkbox, Group, IdentityRow } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { QuickAnswer } from "./Answer.tsx";
import { ApprovalQuick, useApproval } from "./Approval.tsx";
import { type Decide, reloadAfterConflict, useDecide } from "./decide.ts";
import { KindFacts } from "./kinds.tsx";
import { type BatchIneligibleReason, isDeskEffectApprovalItem, isOpen, readPayload } from "./payload.ts";
import { ItemTile, type Processes, type Sectors, useDue, useMayResolve, useOrigin } from "./shared.tsx";

export function DecisionHead({
  workspaceId,
  item,
  approval,
  sectors,
  processes,
  onPage,
}: {
  workspaceId: string;
  item: DecisionItem;
  approval: Approval | undefined;
  sectors: Sectors;
  processes: Processes;
  onPage: boolean;
}) {
  const t = useMessages("decisions");
  const origin = useOrigin(sectors, processes);
  const due = useDue()(item);
  // A closed item says how it ended where an open one says when it is due.
  const value = isOpen(item) ? due?.text : t(`status.${item.status}`);
  return (
    <>
      <IdentityRow
        tile={<ItemTile item={item} />}
        name={item.title}
        nameAs={onPage ? "h1" : "h2"}
        description={origin(item)}
        {...(value !== undefined && { value, valueTone: due?.pressing ? "decision" : "muted" })}
        {...(!onPage && {
          link: (
            <AppLink route="decision" params={{ workspaceId, decisionId: item.id }} aria-label={item.title} />
          ),
          trailing: null,
        })}
      />
      <KindFacts
        workspaceId={workspaceId}
        item={item}
        view={readPayload(item)}
        processes={processes}
        approval={approval}
        onPage={onPage}
      />
    </>
  );
}

export type QueueBatchSelection = {
  active: boolean;
  selected: boolean;
  disabledReason: BatchIneligibleReason | null;
  onToggle: (item: DecisionItem) => void;
};

const ALWAYS_SHOWN_INELIGIBLE = new Set<BatchIneligibleReason>([
  "k3",
  "browser_intervention",
  "effect_unknown",
]);

export function QueueItem({
  workspaceId,
  item,
  sectors,
  processes,
  batch,
}: {
  workspaceId: string;
  item: DecisionItem;
  sectors: Sectors;
  processes: Processes;
  batch?: QueueBatchSelection;
}) {
  const t = useMessages("decisions");
  const decide = useDecide(workspaceId, item);
  const approval = useApproval(workspaceId, item);
  const may = useMayResolve(workspaceId, item);
  const showBatch =
    batch !== undefined &&
    isOpen(item) &&
    (item.kind === "action_approval"
      ? batch.disabledReason === "k3" || batch.disabledReason === "browser_intervention"
      : may.state === "yes");
  const showReason =
    showBatch &&
    batch.disabledReason !== null &&
    (ALWAYS_SHOWN_INELIGIBLE.has(batch.disabledReason) || batch.active);
  return (
    <Group
      className="decision-group"
      role="article"
      aria-label={item.title}
      data-selected={batch?.selected ? "true" : undefined}
    >
      {showBatch && (
        <div className="decision-batch-row">
          <Checkbox
            label={t("batch.selectLabel")}
            aria-label={t("batch.selectItem", { title: item.title })}
            checked={batch.selected}
            disabled={batch.disabledReason !== null}
            onCheckedChange={() => batch.onToggle(item)}
          />
          {showReason && batch.disabledReason !== null && (
            <span className="decision-batch-reason">{t(`batch.ineligible.${batch.disabledReason}`)}</span>
          )}
        </div>
      )}
      <DecisionHead
        workspaceId={workspaceId}
        item={item}
        approval={approval.data}
        sectors={sectors}
        processes={processes}
        onPage={false}
      />
      {decide.conflict !== null && <StaleNote workspaceId={workspaceId} item={item} decide={decide} />}
      {item.kind === "action_approval" ? (
        <ApprovalQuick item={item} approval={approval} decide={decide} />
      ) : (
        isOpen(item) &&
        !isDeskEffectApprovalItem(item) && (
          <QuickAnswer workspaceId={workspaceId} item={item} view={readPayload(item)} decide={decide} />
        )
      )}
    </Group>
  );
}

export function StaleNote({
  workspaceId,
  item,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const reload = () => {
    decide.clearConflict();
    for (const prefix of reloadAfterConflict(workspaceId, item))
      void queryClient.invalidateQueries({ queryKey: prefixKey(client, prefix) });
  };
  return (
    <div className="decision-note decision-note--action" data-tone="decision" role="alert">
      <span>
        <strong>{t("stale.title")}</strong> <span>{describe(decide.conflict)}</span>
      </span>
      <Button variant="quiet" size="sm" onClick={reload}>
        {t("stale.reload")}
      </Button>
    </div>
  );
}
