// An agent's answer waiting as a private draft: only the person who asked sees it, in the channel or the
// thread it answers. They post it as the agent's message (as written or edited) or discard it; until then
// nobody else sees the answer or the run behind it. The list comes from the server and the draft events.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { ReplyDraft } from "@vanr/contract";
import { AgentSigil, Button, Textarea } from "@vanr/ui";
import { Lock } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";

function DraftCard({ draft }: { draft: ReplyDraft }) {
  const t = useMessages("chat");
  const describe = useErrorMessage("chat");
  const { workspaceId, directory } = useConversation();
  const [text, setText] = useState(draft.body);
  const stale = () => [
    { method: "listChannelDrafts" as const, args: { workspaceId, channelId: draft.channelId } },
    { method: "listChannelMessages" as const, args: { workspaceId, channelId: draft.channelId } },
  ];
  const post = useApiMutation("postDraft", { invalidates: stale });
  const discard = useApiMutation("discardDraft", { invalidates: stale });
  const agent = directory.agentName(draft.agentId);
  const body = text.trim();
  const busy = post.isPending || discard.isPending;
  const failed = post.error ?? discard.error;
  return (
    <section className="chat-draft" aria-label={t("draft.label", { agent })}>
      <header className="chat-draft__head">
        <AgentSigil agentId={draft.agentId} name="" size="sm" aria-hidden="true" />
        <span className="chat-draft__who">{t("draft.title", { agent })}</span>
        <span className="chat-draft__private">
          <Lock size={12} aria-hidden="true" />
          {t("draft.private")}
        </span>
      </header>
      <Textarea
        aria-label={t("draft.edit", { agent })}
        value={text}
        rows={Math.min(10, Math.max(3, text.split("\n").length))}
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
      />
      {failed !== null && (
        <p className="chat-note chat-note--danger" role="alert">
          {describe(failed)}
        </p>
      )}
      <div className="chat-draft__bar">
        <Button
          size="sm"
          variant="ghost"
          loading={discard.isPending}
          disabled={busy}
          onClick={() => discard.mutate({ workspaceId, draftId: draft.id })}
        >
          {t("draft.discard")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={post.isPending}
          disabled={busy || body === ""}
          onClick={() =>
            post.mutate({
              workspaceId,
              draftId: draft.id,
              body: body === draft.body.trim() ? {} : { body },
            })
          }
        >
          {text === draft.body ? t("draft.post") : t("draft.postEdited")}
        </Button>
      </div>
    </section>
  );
}

/** The person's drafts for the channel's main conversation, or for one thread. */
export function Drafts({ threadId }: { threadId: string | null }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, channelId } = useConversation();
  const listed = useApiQuery("listChannelDrafts", { workspaceId, channelId });
  if (listed.isError && listed.data === undefined)
    return (
      <p className="chat-note chat-note--danger" role="alert">
        {t("draft.failed")} {describe(listed.error)}{" "}
        <button type="button" className="app-link-button" onClick={() => void listed.refetch()}>
          {common("action.retry")}
        </button>
      </p>
    );
  const here = (listed.data ?? []).filter((draft) => draft.threadId === threadId);
  if (here.length === 0) return null;
  return (
    <div className="chat-drafts">
      {here.map((draft) => (
        <DraftCard key={draft.id} draft={draft} />
      ))}
    </div>
  );
}
