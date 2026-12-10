// The agent's question in the middle of a run, as the conversation shows it: a compact group with the
// question, who asks, and its choices. Only the person who was asked answers (anyone, for a question no person asked),
// by a choice here or by replying in the conversation. While a choice is on its way the others wait
// and the chosen one shows its progress. `question.closed` refetches the conversation, which closes
// the card.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { AgentQuestion } from "@vanr/contract";
import { Button, Group, GroupActions, IdentityRow } from "@vanr/ui";
import { MessageCircleQuestion } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { type Directory, Line, type Me, SourceTile, useOutcome } from "../shared.tsx";

export function QuestionCard({
  workspaceId,
  question,
  me,
  directory,
}: {
  workspaceId: string;
  question: AgentQuestion;
  me: Me;
  directory: Directory;
}) {
  const t = useMessages("control");
  const describe = useErrorMessage("control");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState<string | null>(null);
  const answer = useApiMutation("answerQuestion", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: question.channelId } },
    ],
  });
  const open = question.status === "open";
  const mine = question.askedUserId === null || question.askedUserId === me.userId;
  const title = t("question.label", { agent: directory.agentName(question.agentId) });

  const choose = (choice: string) => {
    setSending(choice);
    answer.mutate(
      { workspaceId, questionId: question.id, body: { choice } },
      {
        onError: (error) => {
          outcome.warn(t("question.failed", { error: describe(error) }));
          // Closed meanwhile: the conversation is read again, which closes the card; other failures can be tried again.
          if (isApiError(error) && error.rawCode === "question.closed")
            void queryClient.invalidateQueries({
              queryKey: prefixKey(client, {
                method: "listChannelMessages",
                args: { workspaceId, channelId: question.channelId },
              }),
            });
        },
        onSettled: () => setSending(null),
      },
    );
  };

  return (
    <Group role="region" aria-label={title} className="control-compact" data-open={open || undefined}>
      <IdentityRow
        tile={<SourceTile agentId={question.agentId} icon={MessageCircleQuestion} size="sm" />}
        name={question.text}
        nameAs="p"
        description={title}
        value={open ? t("question.waiting") : undefined}
        valueTone="decision"
      />
      {question.choices.length > 0 && (
        <GroupActions role="group" aria-label={t("question.choices")} className="control-choices">
          {question.choices.map((choice) => (
            <Button
              key={choice}
              size="sm"
              variant={question.answer === choice ? "primary" : "quiet"}
              aria-pressed={question.answer === choice}
              disabled={!open || !mine || (sending !== null && sending !== choice)}
              loading={sending === choice}
              onClick={() => choose(choice)}
            >
              {choice}
            </Button>
          ))}
        </GroupActions>
      )}
      <Line>
        {question.status === "answered"
          ? t("question.answered", {
              name: directory.personName(question.responderUserId),
              answer: question.answer ?? "",
            })
          : question.status === "expired"
            ? t("question.expired")
            : mine
              ? t("question.orReply")
              : t("question.waitingFor", { name: directory.personName(question.askedUserId) })}
      </Line>
    </Group>
  );
}
