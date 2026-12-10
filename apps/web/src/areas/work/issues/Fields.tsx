// The workspace's typed issue fields: their values as rows of the issue's details, each editor by its kind
// (text, number and link are saved when the field is left; a checkbox is a switch), and the dialog that adds,
// renames and changes the options of a field. Removing a field (and its values) is an admin's.
import { useApiMutation } from "@vanr/client/react";
import type { Issue, IssueField, IssueFieldKind, IssueFieldValue, IssuePatch } from "@vanr/contract";
import { Button, Dialog, DialogContent, Field, Input, Row, Select, SelectItem, SwitchRow } from "@vanr/ui";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { type Actors, useConfigures, useOutcome } from "./shared.tsx";

const FIELD_KINDS: readonly IssueFieldKind[] = [
  "text",
  "number",
  "date",
  "select",
  "checkbox",
  "url",
  "person",
];
/** The server's limits (issue-fields). */
const FIELD_NAME_MAX = 40;
const FIELD_TEXT_MAX = 2000;
const NONE = "__none";

function FieldValue({
  field,
  value,
  actors,
  disabled,
  onSave,
}: {
  field: IssueField;
  value: IssueFieldValue | undefined;
  actors: Actors;
  disabled: boolean;
  onSave: (value: IssueFieldValue | null) => void;
}) {
  const t = useMessages("work");
  const saved = value === undefined ? "" : String(value);
  const [text, setText] = useState(saved);
  const commit = () => {
    const raw = text.trim();
    if (raw === saved) return;
    if (raw === "") return onSave(null);
    if (field.kind !== "number") return onSave(raw);
    const number = Number(raw.replace(",", "."));
    if (Number.isFinite(number)) onSave(number);
  };
  const choose = (options: { value: string; label: string }[]) => (
    <Select
      size="sm"
      aria-label={field.name}
      value={typeof value === "string" ? value : NONE}
      disabled={disabled}
      onValueChange={(next) => onSave(next === NONE ? null : next)}
    >
      <SelectItem value={NONE}>{t("fields.empty")}</SelectItem>
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </Select>
  );
  switch (field.kind) {
    case "select":
      // A retired option isn't offered, but the issue that has it still shows it.
      return choose(
        field.options
          .filter((option) => !option.retired || option.id === value)
          .map((option) => ({ value: option.id, label: option.label })),
      );
    case "person":
      return choose(actors.people.map((person) => ({ value: person.id, label: person.name })));
    case "date":
      return (
        <Input
          size="sm"
          aria-label={field.name}
          type="date"
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onSave(event.target.value === "" ? null : event.target.value)}
        />
      );
    default:
      return (
        <Input
          size="sm"
          aria-label={field.name}
          placeholder={t("fields.empty")}
          inputMode={field.kind === "number" ? "decimal" : undefined}
          type={field.kind === "url" ? "url" : "text"}
          maxLength={FIELD_TEXT_MAX}
          disabled={disabled}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      );
  }
}

/** The workspace's typed fields as rows of the issue's details: a key and its value, edited in place. */
export function IssueFields({
  issue,
  fields,
  actors,
  busy,
  onPatch,
}: {
  issue: Issue;
  fields: readonly IssueField[];
  actors: Actors;
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  return fields.map((field) =>
    field.kind === "checkbox" ? (
      <SwitchRow
        key={field.id}
        title={field.name}
        checked={issue.fields[field.id] === true}
        disabled={busy}
        onCheckedChange={(on) => onPatch({ fields: { [field.id]: on } })}
      />
    ) : (
      <Row
        key={field.id}
        kind="property"
        className="work-issue__edit"
        title={field.name}
        value={
          <FieldValue
            key={`${field.id}:${String(issue.fields[field.id] ?? "")}`}
            field={field}
            value={issue.fields[field.id]}
            actors={actors}
            disabled={busy}
            onSave={(value) => onPatch({ fields: { [field.id]: value } })}
          />
        }
      />
    ),
  );
}

const labelsOf = (text: string) =>
  text
    .split(",")
    .map((label) => label.trim())
    .filter((label) => label !== "");

/**
 * The options after an edit of their labels. An option that keeps its label keeps its id; a label typed over
 * another in the same place, whose old label is gone, is that option renamed and keeps its id too. Either
 * way the issues keep their value in it. Only a label that is new in every sense gets a new option.
 */
/** The options still on the list (a retired one only stays on the issues that had it). */
const listed = (field: IssueField) => field.options.filter((option) => !option.retired);

function editedOptions(field: IssueField, labels: readonly string[]) {
  const before = listed(field);
  const byLabel = new Map(before.map((option) => [option.label, option.id]));
  // A label typed again that only a retired option has brings that option back, with its id.
  const retired = new Map(field.options.filter((option) => option.retired).map((o) => [o.label, o.id]));
  const named = new Set(labels);
  const used = new Set<string>();
  return labels.map((label, at) => {
    const same = byLabel.get(label);
    if (same !== undefined && !used.has(same)) {
      used.add(same);
      return { id: same, label };
    }
    const back = retired.get(label);
    if (back !== undefined && !used.has(back)) {
      used.add(back);
      return { id: back, label };
    }
    const was = before[at];
    if (was !== undefined && !named.has(was.label) && !used.has(was.id)) {
      used.add(was.id);
      return { id: was.id, label };
    }
    return { label };
  });
}

export function FieldsDialog({
  workspaceId,
  fields,
  onClose,
}: {
  workspaceId: string;
  fields: readonly IssueField[];
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const admin = useConfigures(workspaceId);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<IssueFieldKind>("text");
  const [options, setOptions] = useState("");
  const invalidates = () => [
    { method: "listIssueFields" as const, args: { workspaceId } },
    { method: "listIssues" as const, args: { workspaceId } },
    { method: "getIssueBySeq" as const, args: { workspaceId } },
  ];
  const add = useApiMutation("createIssueField", { invalidates, onError: (error) => outcome.failed(error) });
  const change = useApiMutation("updateIssueField", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const remove = useApiMutation("deleteIssueField", {
    invalidates,
    onError: (error) => outcome.failed(error),
  });
  const ready = name.trim() !== "" && (kind !== "select" || labelsOf(options).length > 0);
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="lg" title={t("fields.manage")} closeLabel={common("action.close")}>
        <ul className="work-fields-admin">
          {fields.map((field) => (
            <li key={field.id}>
              <Input
                aria-label={t("fields.nameOf", { name: field.name })}
                defaultValue={field.name}
                maxLength={FIELD_NAME_MAX}
                onBlur={(event) => {
                  const next = event.target.value.trim();
                  if (next !== "" && next !== field.name)
                    change.mutate({ workspaceId, fieldId: field.id, body: { name: next } });
                }}
              />
              <span className="page__muted">{t(`fields.kind.${field.kind}`)}</span>
              {field.kind === "select" && (
                <Input
                  aria-label={t("fields.optionsOf", { name: field.name })}
                  defaultValue={listed(field)
                    .map((option) => option.label)
                    .join(", ")}
                  onBlur={(event) => {
                    const next = labelsOf(event.target.value);
                    const before = listed(field).map((option) => option.label);
                    if (next.length === 0 || next.join("\u0000") === before.join("\u0000")) return;
                    change.mutate({
                      workspaceId,
                      fieldId: field.id,
                      body: { options: editedOptions(field, next) },
                    });
                  }}
                />
              )}
              {admin && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Trash2 size={14} />}
                  aria-label={t("fields.delete", { name: field.name })}
                  loading={remove.isPending && remove.variables?.fieldId === field.id}
                  onClick={() => remove.mutate({ workspaceId, fieldId: field.id })}
                />
              )}
            </li>
          ))}
        </ul>
        <form
          className="work-fields-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            add.mutate(
              {
                workspaceId,
                body: {
                  name: name.trim(),
                  kind,
                  ...(kind === "select" && { options: labelsOf(options).map((label) => ({ label })) }),
                },
              },
              {
                onSuccess: () => {
                  setName("");
                  setOptions("");
                },
              },
            );
          }}
        >
          <Field label={t("fields.name")}>
            <Input
              value={name}
              maxLength={FIELD_NAME_MAX}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field label={t("fields.kind")}>
            <Select
              value={kind}
              onValueChange={(value) => setKind(FIELD_KINDS.find((each) => each === value) ?? "text")}
            >
              {FIELD_KINDS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`fields.kind.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          {kind === "select" && (
            <Field label={t("fields.options")} hint={t("fields.optionsHint")}>
              <Input value={options} onChange={(event) => setOptions(event.target.value)} />
            </Field>
          )}
          <Button type="submit" variant="primary" disabled={!ready} loading={add.isPending}>
            {t("fields.add")}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
