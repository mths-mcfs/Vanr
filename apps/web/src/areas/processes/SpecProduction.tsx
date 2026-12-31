import { Button, Checkbox, Group, GroupActions } from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { useMessages } from "../../i18n/react.tsx";
import { TextOrBindingField } from "./BindingInputEditor.tsx";
import { ChoiceField, TextField } from "./fields.tsx";
import {
  freshDeliverableKey,
  PROCESS_ARTIFACT_KINDS,
  PROCESS_CUSTOMER_RETURN_KINDS,
  type ProcessArtifactKind,
  type ProcessCustomerReturn,
  type ProcessCustomerReturnKind,
  type ProcessDeliverableDecl,
  type ProcessSpec,
  setCustomerReturn,
  setDeliverables,
} from "./spec.ts";

const DELIVERABLES_MODES = ["none", "list"] as const;
type DeliverablesMode = (typeof DELIVERABLES_MODES)[number];

export function SpecProduction({
  spec,
  readOnly,
  onChange,
}: {
  spec: ProcessSpec;
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const hasDesk = spec.triggers.some((trigger) => trigger.kind === "desk");
  const deliverablesList = Array.isArray(spec.deliverables) ? spec.deliverables : null;
  const deliverablesMode: DeliverablesMode = deliverablesList === null ? "none" : "list";
  const showCustomerReturn = hasDesk || spec.customerReturn !== undefined;
  const stepChoices = spec.steps.map((step) => ({ id: step.id, title: step.title || step.id }));

  const updateDeliverable = (index: number, patch: Partial<ProcessDeliverableDecl>) => {
    if (deliverablesList === null) return;
    onChange(
      setDeliverables(
        spec,
        deliverablesList.map((item, at) => {
          if (at !== index) return item;
          const next = { ...item, ...patch };
          if (next.destinationId === "" || next.destinationId === undefined) {
            const { destinationId: _drop, ...clean } = next;
            return clean;
          }
          return next;
        }),
      ),
    );
  };

  const addDeliverable = () => {
    const current = deliverablesList ?? [];
    const key = freshDeliverableKey(current.map((item) => item.key));
    onChange(
      setDeliverables(spec, [
        ...current,
        { key, kind: "wiki_page", title: t("doc.deliverables.defaultTitle"), required: true },
      ]),
    );
  };

  const removeDeliverable = (index: number) => {
    if (deliverablesList === null) return;
    onChange(
      setDeliverables(
        spec,
        deliverablesList.filter((_, at) => at !== index),
      ),
    );
  };

  const switchDeliverablesMode = (mode: DeliverablesMode) => {
    if (mode === deliverablesMode) return;
    if (mode === "none") onChange(setDeliverables(spec, "none"));
    else addDeliverable();
  };

  const switchCustomerReturnKind = (kind: ProcessCustomerReturnKind | "") => {
    if (kind === "" || spec.customerReturn?.kind === kind) return;
    let next: ProcessCustomerReturn;
    if (kind === "none") next = { kind: "none" };
    else if (kind === "reply") next = { kind: "reply", text: "" };
    else next = { kind: "handoff", reason: "" };
    onChange(setCustomerReturn(spec, next));
  };

  const ret = spec.customerReturn;

  return (
    <>
      <Group label={t("doc.deliverables")} className="processes__fields">
        <ChoiceField
          label={t("doc.deliverables.mode")}
          hint={t("doc.deliverables.hint")}
          value={deliverablesMode}
          options={DELIVERABLES_MODES.map((mode) => ({
            value: mode,
            label: t(`doc.deliverables.mode.${mode}`),
          }))}
          onChange={switchDeliverablesMode}
        />
        {deliverablesList !== null && deliverablesList.length === 0 && (
          <p className="processes__field-row processes__hint">{t("doc.deliverables.empty")}</p>
        )}
        {deliverablesList !== null && deliverablesList.length > 0 && (
          <ul className="processes__step-rows" aria-label={t("doc.deliverables.list")}>
            {deliverablesList.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: deliverable keys are edited inline.
              <li key={index} className="processes__field-row processes__form">
                <div className="processes__id-row">
                  <span className="processes__timeline-name">
                    {item.title || item.key || t("doc.deliverables.item", { n: index + 1 })}
                  </span>
                  {!readOnly && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 size={14} aria-hidden="true" />}
                      aria-label={t("doc.deliverables.remove", { n: index + 1 })}
                      onClick={() => removeDeliverable(index)}
                    />
                  )}
                </div>
                <TextField
                  label={t("doc.deliverables.title", { n: index + 1 })}
                  maxLength={200}
                  value={item.title}
                  onChange={(title) => updateDeliverable(index, { title })}
                />
                <TextField
                  label={t("doc.deliverables.key", { n: index + 1 })}
                  mono
                  maxLength={64}
                  value={item.key}
                  onChange={(key) => updateDeliverable(index, { key })}
                />
                <ChoiceField
                  label={t("doc.deliverables.kind", { n: index + 1 })}
                  value={item.kind}
                  options={PROCESS_ARTIFACT_KINDS.map((kind: ProcessArtifactKind) => ({
                    value: kind,
                    label: t(`artifactKind.${kind}`),
                  }))}
                  onChange={(kind) => updateDeliverable(index, { kind })}
                />
                <TextField
                  label={t("doc.deliverables.destinationId", { n: index + 1 })}
                  hint={t("doc.deliverables.destinationId.hint")}
                  mono
                  maxLength={64}
                  value={item.destinationId ?? ""}
                  onChange={(destinationId) =>
                    updateDeliverable(index, {
                      destinationId: destinationId.trim() === "" ? undefined : destinationId.trim(),
                    })
                  }
                />
                <Checkbox
                  label={t("doc.deliverables.required", { n: index + 1 })}
                  checked={item.required === true}
                  disabled={readOnly}
                  onCheckedChange={(checked) => updateDeliverable(index, { required: checked === true })}
                />
              </li>
            ))}
          </ul>
        )}
        {!readOnly && deliverablesList !== null && (
          <GroupActions>
            <Button variant="quiet" icon={<Plus size={16} aria-hidden="true" />} onClick={addDeliverable}>
              {t("doc.deliverables.add")}
            </Button>
          </GroupActions>
        )}
      </Group>

      {showCustomerReturn && (
        <Group label={t("doc.customerReturn")} className="processes__fields">
          <ChoiceField
            label={t("doc.customerReturn.kind")}
            hint={hasDesk ? t("doc.customerReturn.deskHint") : t("doc.customerReturn.hint")}
            value={ret?.kind ?? ""}
            options={[
              ...(ret === undefined ? [{ value: "" as const, label: t("doc.customerReturn.choose") }] : []),
              ...PROCESS_CUSTOMER_RETURN_KINDS.map((kind) => ({
                value: kind,
                label: t(`customerReturn.kind.${kind}`),
              })),
            ]}
            onChange={switchCustomerReturnKind}
          />
          {ret?.kind === "none" && (
            <TextField
              label={t("doc.customerReturn.reason")}
              hint={t("doc.customerReturn.noneReasonHint")}
              multiline
              maxLength={2000}
              value={ret.reason ?? ""}
              onChange={(reason) =>
                onChange(
                  setCustomerReturn(spec, reason.trim() === "" ? { kind: "none" } : { kind: "none", reason }),
                )
              }
            />
          )}
          {ret?.kind === "reply" && (
            <TextOrBindingField
              label={t("doc.customerReturn.text")}
              multiline
              value={ret.text}
              steps={stepChoices}
              onChange={(next) => onChange(setCustomerReturn(spec, { kind: "reply", text: next ?? "" }))}
            />
          )}
          {ret?.kind === "handoff" && (
            <>
              <TextOrBindingField
                label={t("doc.customerReturn.reason")}
                multiline
                value={ret.reason}
                steps={stepChoices}
                onChange={(next) =>
                  onChange(
                    setCustomerReturn(spec, {
                      kind: "handoff",
                      reason: next ?? "",
                      ...(ret.summary === undefined ? {} : { summary: ret.summary }),
                    }),
                  )
                }
              />
              <TextOrBindingField
                label={t("doc.customerReturn.summary")}
                optional
                multiline
                value={ret.summary}
                steps={stepChoices}
                onChange={(next) =>
                  onChange(
                    setCustomerReturn(spec, {
                      kind: "handoff",
                      reason: ret.reason,
                      ...(next === undefined ? {} : { summary: next }),
                    }),
                  )
                }
              />
            </>
          )}
          {!readOnly && !hasDesk && ret !== undefined && (
            <GroupActions>
              <Button variant="quiet" onClick={() => onChange(setCustomerReturn(spec, undefined))}>
                {t("doc.customerReturn.clear")}
              </Button>
            </GroupActions>
          )}
        </Group>
      )}
    </>
  );
}
