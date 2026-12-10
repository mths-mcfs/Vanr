// What the decision is about, as the work left it: the tool results of the run that asked (base rows,
// code output, search hits), the receipt of what an approved action changed, and, when the item names a
// pending change to an agent's instructions, its test run. Each block, with its quiet label, stays out of
// the way while it has nothing to show. The tool cards are the chat's: their styles come along, for a
// decision opened before any conversation.
import "../../styles/chat.css";
import { useApiQuery, useRealtime } from "@vanr/client/react";
import { GroupLabel } from "@vanr/ui";
import { useEffect, useMemo, useRef } from "react";
import { stepsOf } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useChannelSubscription } from "../../realtime/react.tsx";
import { ToolOutputCards } from "../chat/ToolCards.tsx";
import { ActionReceipt, useDirectory, useMe } from "../control/cards.ts";
import { ProposalEval } from "../control/proposals/ProposalEval.tsx";

/** The run's saved tool steps, drawn as the conversation draws them. */
export function RunEvidence({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const t = useMessages("decisions");
  const run = useApiQuery("getRun", { workspaceId, runId }, { retry: false });
  const steps = useMemo(() => (run.data === undefined ? [] : stepsOf(run.data.steps)), [run.data]);
  if (steps.length === 0) return null;
  return (
    <>
      <GroupLabel>{t("evidence.run")}</GroupLabel>
      <ToolOutputCards steps={steps} />
    </>
  );
}

/**
 * What the approved run changed: its answer in the conversation carries the receipt. The answer is posted
 * after the approval settles, so the page follows the conversation, as the chat does, and the receipt (with
 * its undo) appears when the answer lands.
 */
export function RunReceipt({
  workspaceId,
  channelId,
  threadId,
  runId,
  onSubscribed,
}: {
  workspaceId: string;
  channelId: string;
  threadId: string | null;
  runId: string;
  /** Called once the channel subscription is active, so related approval state catches up too. */
  onSubscribed?: () => void;
}) {
  const t = useMessages("decisions");
  const me = useMe(workspaceId);
  const directory = useDirectory(workspaceId);
  const realtime = useRealtime();
  const onSubscribedRef = useRef(onSubscribed);
  onSubscribedRef.current = onSubscribed;
  const messages = useApiQuery(
    "listChannelMessages",
    { workspaceId, channelId, query: threadId === null ? {} : { threadId } },
    { retry: false },
  );
  // Only a conversation the person reads: its messages loaded.
  const readable = messages.data !== undefined;
  useChannelSubscription(readable ? channelId : undefined);
  const { refetch } = messages;
  useEffect(() => {
    if (!readable || realtime === null) return;
    const sync = () => {
      void refetch();
      onSubscribedRef.current?.();
    };
    // The initial reads ran before subscribing. Re-read once the server acknowledges the subscription
    // so a receipt or approval outcome posted between the first snapshot and `subscribed` is never missed.
    if (realtime.isChannelSubscribed(channelId)) {
      sync();
      return;
    }
    return realtime.onChannelSubscribed((subscribedId) => {
      if (subscribedId === channelId) sync();
    });
  }, [readable, realtime, channelId, refetch]);
  const answer = messages.data?.find((message) => message.runId === runId && message.actions.length > 0);
  if (answer === undefined) return null;
  return (
    <>
      <GroupLabel>{t("evidence.receipt")}</GroupLabel>
      <ActionReceipt workspaceId={workspaceId} message={answer} me={me} directory={directory} />
    </>
  );
}

/** The pending change to an agent's instructions the item names, with its before-and-after test run. */
export function LinkedProposal({ workspaceId, proposalId }: { workspaceId: string; proposalId: string }) {
  const t = useMessages("decisions");
  const proposals = useApiQuery("listProposals", { workspaceId }, { retry: false });
  const proposal = proposals.data?.find((each) => each.id === proposalId);
  if (proposal === undefined) return null;
  return (
    <>
      <GroupLabel>{t("evidence.proposal")}</GroupLabel>
      <ProposalEval workspaceId={workspaceId} proposal={proposal} />
    </>
  );
}
