// "What did I miss": a short recap of the channel's main conversation or of one thread, made on request.
// Each point cites the messages it comes from by number; a number opens that message in the conversation.
// The text is plain (no markdown), and a recap made without a model key is marked as a sample.
import { useApiMutation } from "@vanr/client/react";
import type { Recap, RecapSource } from "@vanr/contract";
import { Button, Dialog, DialogContent, Icon, Spinner } from "@vanr/ui";
import { Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";
import { useAuthorName } from "./Message.tsx";

function Source({
  source,
  onOpen,
}: {
  source: RecapSource;
  onOpen: ((messageId: string) => void) | undefined;
}) {
  const t = useMessages("chat");
  const authorName = useAuthorName();
  const label = t("recap.source", { n: source.n, name: authorName(source.author), text: source.excerpt });
  if (onOpen === undefined)
    return (
      <span className="chat-recap__cite" title={label}>
        {source.n}
      </span>
    );
  return (
    <button
      type="button"
      className="chat-recap__cite"
      aria-label={label}
      title={label}
      onClick={() => onOpen(source.messageId)}
    >
      {source.n}
    </button>
  );
}

function RecapBody({ recap, onOpen }: { recap: Recap; onOpen: ((messageId: string) => void) | undefined }) {
  const t = useMessages("chat");
  const { locale } = useLocale();
  const authorName = useAuthorName();
  const byNumber = new Map(recap.sources.map((source) => [source.n, source]));
  if (recap.points.length === 0) return <p className="chat-note">{t("recap.empty")}</p>;
  return (
    <div className="chat-recap">
      {recap.testModel && <p className="chat-note">{t("recap.sample")}</p>}
      <ul className="chat-recap__points">
        {recap.points.map((point, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a recap is shown whole and never reordered.
          <li key={index}>
            <span>{point.text}</span>
            {point.sources.map((n) => {
              const source = byNumber.get(n);
              return source === undefined ? null : <Source key={n} source={source} onOpen={onOpen} />;
            })}
          </li>
        ))}
      </ul>
      <details className="chat-recap__sources">
        <summary>{t("recap.sources", { count: recap.covered })}</summary>
        <ol>
          {recap.sources.map((source) => (
            <li key={source.n} value={source.n}>
              <span className="chat-recap__who">{authorName(source.author)}</span>{" "}
              <time dateTime={source.createdAt}>
                {new Date(source.createdAt).toLocaleString(locale, {
                  dateStyle: "short",
                  timeStyle: "short",
                })}
              </time>
              : {source.excerpt}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

/** The button and the dialog with the recap; `threadId` recaps one thread instead of the channel. */
export function RecapButton({
  threadId,
  onOpenMessage,
}: {
  threadId?: string;
  /** Takes the person to a cited message; left out where the messages can't be scrolled to. */
  onOpenMessage?: (messageId: string) => void;
}) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, channelId } = useConversation();
  const [open, setOpen] = useState(false);
  const recap = useApiMutation("recapChannel");
  const { mutate, reset } = recap;
  useEffect(() => {
    if (open) mutate({ workspaceId, channelId, body: threadId === undefined ? {} : { threadId } });
    else reset();
  }, [open, mutate, reset, workspaceId, channelId, threadId]);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setOpen(true)}
        icon={<Icon icon={Sparkles} size="sm" />}
      >
        {t("recap.button")}
      </Button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            closeLabel={common("action.close")}
            title={threadId === undefined ? t("recap.title") : t("recap.titleThread")}
            description={t("recap.lead")}
          >
            {recap.isPending || recap.isIdle ? (
              <Spinner label={t("recap.making")} />
            ) : recap.isError ? (
              <p className="chat-note chat-note--danger" role="alert">
                {describe(recap.error)}{" "}
                <button
                  type="button"
                  className="app-link-button"
                  onClick={() =>
                    mutate({ workspaceId, channelId, body: threadId === undefined ? {} : { threadId } })
                  }
                >
                  {common("action.retry")}
                </button>
              </p>
            ) : (
              <RecapBody
                recap={recap.data}
                onOpen={
                  onOpenMessage === undefined
                    ? undefined
                    : (messageId) => {
                        setOpen(false);
                        onOpenMessage(messageId);
                      }
                }
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
