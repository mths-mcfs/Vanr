import { CircleAlert } from "lucide-react";
import {
  type AriaAttributes,
  Children,
  type ComponentPropsWithRef,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
  useId,
} from "react";
import { cx } from "../internal/cx.ts";
import { Icon } from "./Icon.tsx";

export type FieldRole = "labelable" | "group";

export function markFieldControl<T extends object>(component: T, role: FieldRole): T {
  Object.defineProperty(component, FIELD_ROLE, { value: role });
  return component;
}

const FIELD_ROLE = Symbol.for("vanr.fieldRole");

function fieldRoleOf(type: unknown): FieldRole | undefined {
  if ((typeof type !== "function" && typeof type !== "object") || type === null) return undefined;
  const role: unknown = Reflect.get(type, FIELD_ROLE);
  return role === "labelable" || role === "group" ? role : undefined;
}

type FoundControl = { role: FieldRole; id: string | undefined };

function findControls(children: ReactNode, found: FoundControl[] = []): FoundControl[] {
  for (const child of Children.toArray(children)) {
    if (!isValidElement<{ id?: unknown; children?: ReactNode }>(child)) continue;
    const role = fieldRoleOf(child.type);
    if (role !== undefined) {
      found.push({ role, id: typeof child.props.id === "string" ? child.props.id : undefined });
    } else if (typeof child.type === "string" || child.type === Fragment) {
      findControls(child.props.children, found);
    }
  }
  return found;
}

type FieldMode = "single" | "group" | "unseen";

type FieldContextValue = {
  mode: FieldMode;
  controlId: string | undefined;
  labelId: string;
  describedBy: string | undefined;
  invalid: boolean;
  required: boolean;
  disabled: boolean;
};

const FieldContext = createContext<FieldContextValue | null>(null);

export type FieldControlProps = {
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
  "aria-labelledby"?: string;
  required?: boolean;
  disabled?: boolean;
};

export function joinIds(...ids: Array<string | false | null | undefined>): string | undefined {
  return ids.filter(Boolean).join(" ") || undefined;
}

export function useFieldControl(
  own: FieldControlProps,
  options: { kind: "text" | "choice" | "group" } = { kind: "text" },
) {
  const field = useContext(FieldContext);
  if (field === null) return own;
  const caller = own["aria-labelledby"];
  const namedByField = field.mode === "single" ? caller !== undefined : options.kind === "group";
  return {
    id: field.mode === "single" ? field.controlId : own.id,
    "aria-describedby":
      field.mode === "group" && options.kind !== "group"
        ? own["aria-describedby"]
        : joinIds(field.describedBy, own["aria-describedby"]),
    "aria-invalid": own["aria-invalid"] ?? (field.invalid || undefined),
    "aria-labelledby": namedByField ? joinIds(field.labelId, caller) : caller,
    required: own.required ?? (field.required || undefined),
    disabled: own.disabled ?? (field.disabled || undefined),
  };
}

export type FieldProps = Omit<ComponentPropsWithRef<"div">, "children"> & {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  disabled?: boolean;
  requiredLabel?: string;
  controlId?: string;
  children: ReactNode;
};

export function Field({
  label,
  hint,
  error,
  required = false,
  disabled = false,
  requiredLabel,
  controlId,
  children,
  className,
  ...props
}: FieldProps) {
  const generated = useId();
  const controls = findControls(children);
  const only = controls.length === 1 ? controls[0] : undefined;
  const mode: FieldMode = only?.role === "labelable" ? "single" : controls.length === 0 ? "unseen" : "group";
  const id = mode === "single" ? (controlId ?? only?.id ?? `${generated}-control`) : controlId;
  const labelId = `${generated}-label`;
  const hintId = hint === undefined ? undefined : `${generated}-hint`;
  const errorId = error === undefined || error === null || error === false ? undefined : `${generated}-error`;
  const describedBy = joinIds(hintId, errorId);
  const value: FieldContextValue = {
    mode,
    controlId: id,
    labelId,
    describedBy,
    invalid: errorId !== undefined,
    required,
    disabled,
  };
  const labelContent = (
    <>
      {label}
      {required && requiredLabel !== undefined && <span className="vr-field__required">{requiredLabel}</span>}
    </>
  );
  const wrapInGroup = mode === "group" && controls.length > 1;
  return (
    <div
      {...props}
      className={cx("vr-field", className)}
      data-invalid={value.invalid || undefined}
      data-disabled={disabled || undefined}
    >
      {mode === "group" ? (
        <span className="vr-field__label" id={labelId}>
          {labelContent}
        </span>
      ) : (
        <label className="vr-field__label" id={labelId} htmlFor={id}>
          {labelContent}
        </label>
      )}
      <FieldContext.Provider value={value}>
        {wrapInGroup ? (
          <fieldset className="vr-field__group" aria-labelledby={labelId} aria-describedby={describedBy}>
            {children}
          </fieldset>
        ) : (
          children
        )}
      </FieldContext.Provider>
      {hintId !== undefined && (
        <p className="vr-field__hint" id={hintId}>
          {hint}
        </p>
      )}
      {errorId !== undefined && (
        <p className="vr-field__error" id={errorId}>
          <Icon icon={CircleAlert} size="sm" className="vr-field__error-icon" />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}
