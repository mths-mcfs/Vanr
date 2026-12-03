// A form over the base's table: the properties the view asks for, filled and sent as one new row. Every
// choice uses the grid's own control. What is typed is a draft until the row is confirmed: it outlives a
// refusal, a reload and the end of the session.
import { useForm, useStore } from "@tanstack/react-form";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { type KeyPrefix, useApiMutation } from "@vanr/client/react";
import type { Base, BaseLinkedRow, BasePropDef, BaseRow } from "@vanr/contract";
import { applyProps, type PropDef } from "@vanr/engine/props";
import { Button, Callout, Field, Input, useToast } from "@vanr/ui";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { useRuntime } from "../../../app/context.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useDraft } from "../../../session/react.tsx";
import { CellEditor, parseNumber, TEXT_MAX } from "./cells.tsx";
import { formDefs } from "./model.ts";
import type { ViewProps } from "./views.tsx";

type Draft = Record<string, unknown>;
const EMPTY: Draft = {};

/** A form as it is kept. `unsure`: sent, with no answer yet. `linked`: the rows it picked, by name. */
const Kept = z.object({
  values: z.record(z.string(), z.unknown()),
  unsure: z.boolean(),
  linked: z.record(z.string(), z.custom<BaseLinkedRow>()),
});
function readKept(text: string): z.infer<typeof Kept> {
  try {
    return Kept.parse(JSON.parse(text));
  } catch {
    return { values: EMPTY, unsure: false, linked: {} };
  }
}

/** The server said no, also to a call canceled after its answer. Any other failure may hide a saved row. */
const refused = (error: unknown) =>
  isApiError(error) && /^4/.test(`${error.cause instanceof Response ? error.cause.status : error.status}`);
const isTyped = (def: BasePropDef) => def.type === "text" || def.type === "url" || def.type === "number";

/** A field as the row stores it; null when it was left empty, undefined when it doesn't fit the property. */
function toValue(def: BasePropDef, value: unknown): unknown {
  if (value === undefined || value === null || value === "") return null;
  if (Array.isArray(value) && value.length === 0) return null;
  const parsed = def.type === "number" ? parseNumber(String(value)) : value;
  if (parsed === null || parsed === undefined) return parsed;
  return applyProps([def as PropDef], {}, { [def.id]: parsed }).ok ? parsed : undefined;
}

/** What a cell control reads from a row that doesn't exist yet: its values. */
const draftRow = (tableId: string, props: Draft): BaseRow => {
  const nobody = { type: "person", id: "" } as const;
  return {
    id: "",
    databaseId: "",
    tableId,
    position: "",
    props,
    computed: {},
    createdAt: "",
    createdBy: nobody,
    editedAt: "",
    editedBy: nobody,
    hasBody: false,
    version: 0,
  };
};

export function FormView({
  base,
  stale,
  onCheck,
  ...props
}: Pick<ViewProps, "workspaceId" | "table" | "view" | "context" | "name" | "onOpen"> & {
  base: Base;
  /** What a new row makes stale. */
  stale: KeyPrefix[];
  /** Shows every row, to look for one that may be saved. */
  onCheck: () => void;
}) {
  const t = useMessages("files");
  const { workspaceId, table, view } = props;
  const describe = useErrorMessage("files");
  const formId = useId();
  const defs = formDefs(table, view.config);
  const toast = useToast();
  const { drafts } = useRuntime();
  const draftId = `bases.form.${workspaceId}.${base.id}.${view.id}`;
  const create = useApiMutation("createBaseTableRow", { mutationKey: [draftId], invalidates: () => stale });
  const [draft, setDraft] = useDraft(draftId);
  const kept = readKept(draft);
  const keep = (values: Draft, unsure: boolean, picked: Record<string, BaseLinkedRow> = {}) => {
    const linked = { ...readKept(drafts.read(draftId) ?? "").linked, ...picked };
    setDraft(JSON.stringify({ values, unsure, linked }));
  };
  // A row can be answered after its form was left, and maybe opened again: what is typed by then is in the
  // draft, not in the form that sent it.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const form = useForm({
    defaultValues: EMPTY,
    // A field that was wrong is checked again when the form is sent, not only when it is left.
    canSubmitWhenInvalid: true,
    listeners: {
      onMount: ({ formApi }) => {
        for (const [id, value] of Object.entries(kept.values))
          formApi.setFieldValue(id, value, { dontRunListeners: true });
      },
      onChange: ({ formApi, fieldApi }) => {
        keep(formApi.state.values, kept.unsure || formApi.state.isSubmitting);
        // What was wrong goes with the first key: the button below doesn't move under the pointer.
        fieldApi.setMeta((meta) => ({ ...meta, errorMap: {} }));
      },
    },
    validators: {
      onSubmit: ({ value }) =>
        defs.every((def) => toValue(def, value[def.id]) === null) ? t("form.nothing") : undefined,
    },
    // The last row's "added" would sit beside what is wrong with this one.
    onSubmitInvalid: () => create.reset(),
    onSubmit: async ({ value, formApi }) => {
      const filled = defs.flatMap((def) => {
        const each = toValue(def, value[def.id]);
        return each === null ? [] : [[def.id, each] as const];
      });
      keep(value, true);
      const typedNow = () =>
        mounted.current ? formApi.state.values : readKept(drafts.read(draftId) ?? "").values;
      try {
        await create.mutateAsync({
          workspaceId,
          baseId: base.id,
          tableId: table.id,
          body: { props: Object.fromEntries(filled) },
        });
        // What was typed while the row was on its way is the start of the next one.
        const typed = Object.entries(typedNow()).filter(
          ([id, each]) => JSON.stringify(each) !== JSON.stringify(value[id]),
        );
        if (mounted.current) {
          formApi.reset();
          for (const [id, each] of typed) formApi.setFieldValue(id, each);
        }
        if (typed.length === 0) setDraft("");
        else keep(Object.fromEntries(typed), false);
      } catch (error) {
        const canceled = isApiError(error) && error.code === "canceled";
        // Someone else's sign-in cancels the call and drops this draft: it stays dropped.
        if (!refused(error) || (canceled && drafts.read(draftId) === undefined)) return;
        keep(typedNow(), false);
        if (!mounted.current && !canceled)
          toast.push({ tone: "danger", title: t("form.refused"), description: describe(error) });
      }
    },
  });
  const submitting = useStore(form.store, (state) => state.isSubmitting);
  const inFlight = useIsMutating({ mutationKey: [draftId] }) > 0;
  const sending = submitting || inFlight;
  const unsure = kept.unsure && !sending;
  // Opened while its last row is still on the way: it waits for that answer, then shows what it left.
  const queries = useQueryClient();
  const [follows, setFollows] = useState(() => queries.isMutating({ mutationKey: [draftId] }) > 0);
  useEffect(() => {
    if (!follows || inFlight) return;
    setFollows(false);
    const left = drafts.read(draftId) ?? "";
    form.reset();
    for (const [id, value] of Object.entries(readKept(left).values))
      form.setFieldValue(id, value, { dontRunListeners: true });
    setDraft(left);
  }, [follows, inFlight, drafts, draftId, form, setDraft]);
  if (defs.length === 0) return <p className="page__muted">{t("form.noFields")}</p>;
  return (
    <form
      className="bases__form"
      aria-label={props.name}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!unsure) void form.handleSubmit();
      }}
    >
      {defs.map((def) => {
        const id = `${formId}-${def.id}`;
        const check = ({ value }: { value: unknown }) =>
          toValue(def, value) !== undefined
            ? undefined
            : t(
                def.type === "number"
                  ? "form.notNumber"
                  : def.type === "url"
                    ? "form.notUrl"
                    : "form.notValid",
              );
        return (
          <form.Field key={def.id} name={def.id} validators={{ onBlur: check, onSubmit: check }}>
            {(field) => {
              const error = field.state.meta.errors.find((each) => each !== undefined);
              return (
                <Field label={def.name} controlId={id} {...(error !== undefined && { error: String(error) })}>
                  {isTyped(def) ? (
                    <Input
                      id={id}
                      value={typeof field.state.value === "string" ? field.state.value : ""}
                      maxLength={TEXT_MAX}
                      {...(def.type === "number" && { inputMode: "decimal" as const })}
                      {...(def.type === "url" && { inputMode: "url" as const })}
                      onChange={(event) => field.handleChange(event.target.value)}
                      onBlur={field.handleBlur}
                    />
                  ) : (
                    <CellEditor
                      workspaceId={workspaceId}
                      def={def}
                      row={draftRow(table.id, { [def.id]: field.state.value })}
                      context={{ ...props.context, linked: kept.linked }}
                      onPicked={(linked) => keep(form.state.values, kept.unsure, linked)}
                      rowTitle=""
                      relationTargets={base.relationTargets}
                      onSave={field.handleChange}
                      label={def.name}
                      id={id}
                    />
                  )}
                </Field>
              );
            }}
          </form.Field>
        );
      })}
      <form.Subscribe selector={(state) => state.errorMap.onSubmit}>
        {(error) =>
          typeof error === "string" && (
            <p className="bases__error" role="alert">
              {error}
            </p>
          )
        }
      </form.Subscribe>
      {create.isError && !unsure && (
        <p className="bases__error" role="alert">
          {describe(create.error)}
        </p>
      )}
      {unsure && (
        <Callout
          tone="warning"
          role="alert"
          title={t("form.unsure")}
          actions={
            <>
              <Button size="sm" onClick={onCheck}>
                {t("form.check")}
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  create.reset();
                  form.reset();
                  setDraft("");
                }}
              >
                {t("form.wasSaved")}
              </Button>
              <Button size="sm" onClick={() => void form.handleSubmit()}>
                {t("form.notSaved")}
              </Button>
            </>
          }
        >
          {t("form.unsureBody")}
        </Callout>
      )}
      <div className="files__actions">
        {!unsure && (
          <Button type="submit" variant="primary" loading={sending}>
            {t("form.send")}
          </Button>
        )}
        {create.isSuccess && (
          <>
            <span className="files__meta" role="status">
              {t("form.sent")}
            </span>
            <Button variant="ghost" onClick={() => props.onOpen(create.data)}>
              {t("form.open")}
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
