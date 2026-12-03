// A long task of an MCP connector, as the conversation shows it: open while the service works, asking when the
// service has a question (only the run's answerer fills it in, here), and closed with the result or the failure.
// The server rewrites the message's card and announces it with `connector.task`, which refetches the conversation.
// The result is the service's text: it shows as text, never as markup.
import { useApiMutation } from "@vanr/client/react";
import {
  type ConnectorFormField,
  type ConnectorTaskCard,
  type ConnectorTaskInput,
  can,
} from "@vanr/contract";
import { AgentSigil, Button, Field, Input, Select, SelectItem, StatusBadge, type WorkStatus } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { type Directory, type Me, mayManageAgents, useOutcome } from "../shared.tsx";

const BADGE: Record<ConnectorTaskCard["status"], WorkStatus> = {
  working: "running",
  input_required: "awaiting-reply",
  completed: "done",
  failed: "failed",
  expired: "failed",
  cancelled: "paused",
};

type Values = Record<string, Record<string, string>>;

/** The value as the server takes it: a number in a numeric field, true or false in a yes/no one. */
function typed(field: ConnectorFormField, raw: string): string | number | boolean {
  if (field.kind === "boolean") return raw === "yes";
  if ((field.kind === "number" || field.kind === "integer") && raw.trim() !== "") return Number(raw);
  return raw;
}

export function ConnectorTaskCardView({
  workspaceId,
  card,
  agentId,
  me,
  directory,
}: {
  workspaceId: string;
  card: ConnectorTaskCard;
  agentId: string;
  me: Me;
  directory: Directory;
}) {
  const t = useMessages("control");
  const outcome = useOutcome();
  const [values, setValues] = useState<Values>({});
  const [sending, setSending] = useState<"send" | "decline" | null>(null);
  const answer = useApiMutation("answerConnectorTask");
  const cancel = useApiMutation("cancelConnectorTask");
  const title = t("task.title", { agent: directory.agentName(agentId), service: card.label });
  const asking = card.status === "input_required" && card.forms.length > 0;
  const open = card.status === "working" || card.status === "input_required";
  const mine = card.answerer === me.userId;
  const mayCancel = mine || can(me.role, "configure") || mayManageAgents(me);
  const busy = sending !== null || cancel.isPending;

  const set = (form: string, field: string, value: string) =>
    setValues((prev) => ({ ...prev, [form]: { ...prev[form], [field]: value } }));

  const send = (decline: boolean) => {
    const responses: ConnectorTaskInput["responses"] = {};
    for (const form of card.forms) {
      if (decline) {
        responses[form.key] = { action: "decline" };
        continue;
      }
      const filled: Record<string, string | number | boolean> = {};
      for (const field of form.fields) {
        const raw = values[form.key]?.[field.key];
        if (raw !== undefined && raw !== "") filled[field.key] = typed(field, raw);
      }
      responses[form.key] = { action: "accept", values: filled };
    }
    setSending(decline ? "decline" : "send");
    answer.mutate(
      { workspaceId, taskId: card.taskId, body: { responses } },
      { onError: (error) => outcome.failed(error), onSettled: () => setSending(null) },
    );
  };

  const onCancel = () =>
    cancel.mutate({ workspaceId, taskId: card.taskId }, { onError: (error) => outcome.failed(error) });

  const control = (formKey: string, field: ConnectorFormField) => {
    const value = values[formKey]?.[field.key] ?? "";
    if (field.kind === "boolean" || field.kind === "choice") {
      const options =
        field.kind === "boolean"
          ? [
              { value: "yes", label: t("task.yes") },
              { value: "no", label: t("task.no") },
            ]
          : field.choices.map((c) => ({ value: c, label: c }));
      return (
        <Select
          size="sm"
          value={value || undefined}
          placeholder={t("task.choose")}
          disabled={!mine || busy}
          onValueChange={(next) => set(formKey, field.key, next)}
        >
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </Select>
      );
    }
    return (
      <Input
        size="sm"
        value={value}
        inputMode={field.kind === "text" ? undefined : "decimal"}
        disabled={!mine || busy}
        onChange={(e) => set(formKey, field.key, e.target.value)}
      />
    );
  };

  return (
    <section
      className="control-card"
      data-open={card.status === "input_required" || undefined}
      aria-label={title}
    >
      <header className="approval__head">
        <AgentSigil agentId={agentId} name="" aria-hidden="true" size="sm" />
        <span className="approval__asks">{title}</span>
        <StatusBadge status={BADGE[card.status]} label={t(`task.status.${card.status}`)} />
      </header>
      <p className="control-note">{t("task.tool", { tool: card.tool })}</p>
      {card.statusMessage && !card.result && <p className="control-card__text">{card.statusMessage}</p>}
      {asking && (
        <>
          {card.forms.map((form) => (
            <fieldset key={form.key} className="control-task__form">
              <legend className="control-card__text">{form.message}</legend>
              {form.fields.map((field) => (
                <Field key={field.key} label={field.title} required={field.required}>
                  {control(form.key, field)}
                </Field>
              ))}
            </fieldset>
          ))}
          {mine ? (
            <div className="approval__actions">
              <Button
                variant="secondary"
                loading={sending === "decline"}
                disabled={busy}
                onClick={() => send(true)}
              >
                {t("task.decline")}
              </Button>
              <Button
                variant="primary"
                loading={sending === "send"}
                disabled={busy}
                onClick={() => send(false)}
              >
                {t("task.send")}
              </Button>
            </div>
          ) : (
            <p className="control-note">
              {t("task.waitingFor", { name: directory.personName(card.answerer) })}
            </p>
          )}
        </>
      )}
      {card.result !== null && (
        <>
          <p className="control-note">{t(card.isError ? "task.failedWith" : "task.result")}</p>
          <pre className="control-task__result" data-error={card.isError || undefined}>
            {card.result}
          </pre>
        </>
      )}
      {open && mayCancel && (
        <div className="approval__actions">
          <Button variant="ghost" size="sm" loading={cancel.isPending} disabled={busy} onClick={onCancel}>
            {t("task.cancel")}
          </Button>
        </div>
      )}
    </section>
  );
}
