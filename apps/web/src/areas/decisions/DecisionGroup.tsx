// One decision as a group: an identity row (the sector's tile, what is asked, where it came from, when it is
// due), the evidence and the reason it stopped as key-value rows, then the answer. The queue shows one per
// waiting item and the person decides in it; the item's page opens with the same head.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useVanrClient } from "@vanr/client/react";
import type { Approval, DecisionItem } from "@vanr/contract";
import { Button, Group, IdentityRow } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { QuickAnswer } from "./Answer.tsx";
import { ApprovalQuick, useApproval } from "./Approval.tsx";
import { type Decide, reloadAfterConflict, useDecide } from "./decide.ts";
import { KindFacts } from "./kinds.tsx";
import { isOpen, readPayload } from "./payload.ts";
import { ItemTile, type Processes, type Sectors, useDue, useOrigin } from "./shared.tsx";

/** The identity row and the facts: the queue's group and the page's first group both open with it. */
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

/** A waiting item in the queue, decided where it stands. */
export function QueueItem({
  workspaceId,
  item,
  sectors,
  processes,
}: {
  workspaceId: string;
  item: DecisionItem;
  sectors: Sectors;
  processes: Processes;
}) {
  const decide = useDecide(workspaceId, item);
  const approval = useApproval(workspaceId, item);
  return (
    <Group className="decision-group" role="article" aria-label={item.title}>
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
        isOpen(item) && (
          <QuickAnswer workspaceId={workspaceId} item={item} view={readPayload(item)} decide={decide} />
        )
      )}
    </Group>
  );
}

/**
 * The item moved since it was shown: nothing was written. Reloading reads again the item, the approval behind
 * it and the wiki pages an edit was drafted over, so the next attempt is made on what is there now.
 */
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
