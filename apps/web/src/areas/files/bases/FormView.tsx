// A form over the base's table: the properties the view asks for, filled and sent as one new row. Every
// choice uses the grid's own control; what is typed stays in the form until it is sent, and is kept when
// the row is refused.
import { useForm } from "@tanstack/react-form";
import { type KeyPrefix, useApiMutation } from "@vanr/client/react";
import type { Base, BasePropDef, BaseRow } from "@vanr/contract";
import { applyProps, type PropDef } from "@vanr/engine/props";
import { Button, Field, Input } from "@vanr/ui";
import { useId } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { CellEditor, parseNumber, TEXT_MAX } from "./cells.tsx";
import { formDefs } from "./model.ts";
import type { ViewProps } from "./views.tsx";

type Draft = Record<string, unknown>;
const EMPTY: Draft = {};

const isTyped = (def: BasePropDef) => def.type === "text" || def.type === "url" || def.type === "number";

/** A field as the row stores it; null when it was left empty, undefined when it doesn't fit the property. */
function toValue(def: BasePropDef, value: unknown): unknown {
  if (value === undefined || value === null || value === "" || value === false) return null;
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
  ...props
}: Pick<ViewProps, "workspaceId" | "table" | "view" | "context" | "name" | "onOpen"> & {
  base: Base;
  /** What a new row makes stale. */
  stale: KeyPrefix[];
}) {
  const t = useMessages("files");
  const { workspaceId, table, view } = props;
  const describe = useErrorMessage("files");
  const formId = useId();
  const defs = formDefs(table, view.config);
  const create = useApiMutation("createBaseTableRow", { invalidates: () => stale });
  const form = useForm({
    defaultValues: EMPTY,
    // A field that was wrong is checked again when the form is sent, not only when it is left.
    canSubmitWhenInvalid: true,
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
      try {
        await create.mutateAsync({
          workspaceId,
          baseId: base.id,
          tableId: table.id,
          body: { props: Object.fromEntries(filled) },
        });
        // What was typed while the row was on its way is the start of the next one.
        const typed = Object.entries(formApi.state.values).filter(([id, each]) => each !== value[id]);
        formApi.reset();
        for (const [id, each] of typed) formApi.setFieldValue(id, each);
      } catch {
        // The alert says why; what was typed stays.
      }
    },
  });
  if (defs.length === 0) return <p className="page__muted">{t("form.noFields")}</p>;
  return (
    <form
      className="bases__form"
      aria-label={props.name}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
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
                      context={props.context}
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
      {create.isError && (
        <p className="bases__error" role="alert">
          {describe(create.error)}
        </p>
      )}
      <div className="files__actions">
        <Button type="submit" variant="primary" loading={create.isPending}>
          {t("form.send")}
        </Button>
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
