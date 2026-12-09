// The small form controls the document view is made of: a text, a number, a choice, a list of ids and a JSON
// object, each labeled, each reporting a value only when it can be one.
import { Field, Input, Textarea } from "@vanr/ui";
import { useId, useState } from "react";
import { readJsonObject } from "./shared.tsx";

export function TextField({
  label,
  value,
  onChange,
  hint,
  multiline = false,
  mono = false,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  multiline?: boolean;
  mono?: boolean;
  maxLength?: number;
}) {
  return (
    <Field label={label} {...(hint !== undefined && { hint })}>
      {multiline ? (
        <Textarea
          mono={mono}
          rows={mono ? 6 : 3}
          value={value}
          {...(maxLength !== undefined && { maxLength })}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <Input
          mono={mono}
          value={value}
          {...(maxLength !== undefined && { maxLength })}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

/** A whole number; empty is "not set" (undefined), and only a valid number is reported. */
export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  hint,
}: {
  label: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  min?: number;
  max?: number;
  hint?: string;
}) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    if (Number(text) !== value) setText(value === undefined ? "" : String(value));
  }
  return (
    <Field label={label} {...(hint !== undefined && { hint })}>
      <Input
        type="number"
        inputMode="numeric"
        value={text}
        {...(min !== undefined && { min })}
        {...(max !== undefined && { max })}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          if (next.trim() === "") onChange(undefined);
          else if (Number.isFinite(Number(next))) onChange(Math.round(Number(next)));
        }}
      />
    </Field>
  );
}

export function ChoiceField<T extends string>({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  hint?: string;
}) {
  const id = useId();
  return (
    <Field label={label} controlId={id} {...(hint !== undefined && { hint })}>
      <select
        id={id}
        className="processes__select"
        value={value}
        onChange={(event) => {
          const picked = options.find((option) => option.value === event.target.value);
          if (picked !== undefined) onChange(picked.value);
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Ids separated by commas. */
export function IdListField({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  hint?: string;
}) {
  const [text, setText] = useState(value.join(", "));
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    if (split(text).join(",") !== value.join(",")) setText(value.join(", "));
  }
  return (
    <Field label={label} {...(hint !== undefined && { hint })}>
      <Input
        mono
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          onChange(split(event.target.value));
        }}
      />
    </Field>
  );
}

const split = (text: string) =>
  text
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "");

/** A JSON object; empty is "not set". Text that is not an object stays in the box with an error. */
export function JsonField({
  label,
  value,
  onChange,
  error,
  hint,
}: {
  label: string;
  value: Record<string, unknown> | undefined;
  onChange: (value: Record<string, unknown> | undefined) => void;
  error: string;
  hint?: string;
}) {
  const write = (object: Record<string, unknown> | undefined) =>
    object === undefined ? "" : JSON.stringify(object, null, 2);
  const [text, setText] = useState(write(value));
  const [shown, setShown] = useState(value);
  const read = readJsonObject(text);
  if (shown !== value) {
    setShown(value);
    if (!read.ok || JSON.stringify(read.value) !== JSON.stringify(value ?? {})) setText(write(value));
  }
  return (
    <Field label={label} error={read.ok ? undefined : error} {...(hint !== undefined && { hint })}>
      <Textarea
        mono
        rows={4}
        spellCheck={false}
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          const parsed = readJsonObject(next);
          if (parsed.ok) onChange(next.trim() === "" ? undefined : parsed.value);
        }}
      />
    </Field>
  );
}
