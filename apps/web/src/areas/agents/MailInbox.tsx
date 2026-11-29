// The agent's own mailbox, on the access tab: create its address, see what came in and went out, remove it. Only
// whoever edits the agent sees it (mail can carry sign-in codes). Incoming text is from outside: it shows as plain
// text, without links or mentions. The workspace's mailboxes are the Sources' part; this one is the agent's own.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail, AgentMailInboxView } from "@vanr/contract";
import { Button, Chip, ConfirmDialog, EmptyState } from "@vanr/ui";
import { useState } from "react";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, Section, useOutcome } from "./shared.tsx";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

export function MailInbox(props: Props) {
  const t = useMessages("agents");
  if (!props.rights.editor) return null;
  return (
    <Section title={t("inbox.title")} help={t("inbox.help", { agent: props.agent.name })}>
      <Body {...props} />
    </Section>
  );
}

function Body({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const args = { workspaceId, agentId: agent.id };
  const view = useApiQuery("getAgentMailInbox", args);
  if (view.isPending) return <PartLoading />;
  if (view.isError)
    return <PartError title={t("inbox.failed")} error={view.error} onRetry={() => void view.refetch()} />;
  return <Loaded agent={agent} workspaceId={workspaceId} rights={rights} view={view.data} />;
}

function Loaded({ agent, workspaceId, rights, view }: Props & { view: AgentMailInboxView }) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const [removing, setRemoving] = useState(false);
  const args = { workspaceId, agentId: agent.id };
  const invalidates = () => [{ method: "getAgentMailInbox" as const, args }];
  const create = useApiMutation("createAgentMailInbox", { invalidates });
  const remove = useApiMutation("deleteAgentMailInbox", { invalidates });
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
  const { inbox, messages } = view;

  if (!inbox)
    return view.available ? (
      <div className="section-form__actions">
        <Button
          variant="primary"
          loading={create.isPending}
          disabled={!rights.editLook}
          onClick={() => create.mutate(args, { onError: (error) => outcome.failed(error) })}
        >
          {t("inbox.create", { agent: agent.name })}
        </Button>
      </div>
    ) : (
      <p className="page__muted">{t("inbox.unavailable")}</p>
    );

  return (
    <>
      <p className="agent-inbox__address">
        <code>{inbox.address}</code>
        <Chip>{t("inbox.cap", { count: inbox.dailySendCap })}</Chip>
      </p>
      {messages.length === 0 ? (
        <EmptyState title={t("inbox.empty")} />
      ) : (
        <ul className="agent-inbox__list" aria-label={t("inbox.messages")}>
          {messages.map((m) => (
            <li key={m.id}>
              <details className="agent-inbox__row">
                <summary>
                  <Chip>{m.direction === "in" ? t("inbox.in") : t("inbox.out")}</Chip>
                  <span className="agent-inbox__who">{m.direction === "in" ? m.from : m.to.join(", ")}</span>
                  <span className="agent-inbox__subject">{m.subject || t("inbox.noSubject")}</span>
                  <time className="page__muted" dateTime={m.at}>
                    {date(m.at)}
                  </time>
                </summary>
                <pre className="agent-inbox__text">{m.text}</pre>
              </details>
            </li>
          ))}
        </ul>
      )}
      {rights.editLook && (
        <div className="section-form__actions">
          <Button variant="ghost" onClick={() => setRemoving(true)}>
            {t("inbox.remove")}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        tone="danger"
        title={t("inbox.removeTitle", { address: inbox.address })}
        description={t("inbox.removeBody")}
        confirmLabel={t("inbox.removeYes")}
        cancelLabel={t("inbox.keep")}
        confirming={remove.isPending}
        onConfirm={() =>
          remove.mutate(args, {
            onSuccess: () => setRemoving(false),
            onError: (error) => {
              setRemoving(false);
              outcome.failed(error);
            },
          })
        }
      />
    </>
  );
}
