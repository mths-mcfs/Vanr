import "../chat/styles/rich.css";
import "../chat/styles/tool-cards.css";
import { useApiQuery, useRealtime } from "@vanr/client/react";
import { GroupLabel } from "@vanr/ui";
import { useEffect, useMemo, useRef } from "react";
import { stepsOf } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useChannelSubscription } from "../../realtime/react.tsx";
import { ToolOutputCards } from "../chat/ToolCards.tsx";
import { ActionReceipt, useDirectory, useMe } from "../control/cards.ts";
import { ProposalEval } from "../control/proposals/ProposalEval.tsx";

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
