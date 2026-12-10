// How the signed-in person appears in this workspace: their name, their handle (what others type
// after @) and their own time zone, or the workspace's when they leave it empty. Each value is a
// row that opens its own small editor.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Person } from "@vanr/contract";
import { Avatar, Field, Group, IdentityRow, Input, Row } from "@vanr/ui";
import { useRef, useState } from "react";
import { useRuntime } from "../../../app/context.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useSession } from "../../../session/react.tsx";
import {
  EditDialog,
  isTimeZone,
  SectionError,
  SectionLoading,
  timeZones,
  useOutcome,
  useWorkspaceAccess,
} from "./shared.tsx";

// The server's rules (routes/workspaces.ts and HANDLE_RE in the engine).
const NAME_MAX = 80;
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

type Key = "name" | "handle" | "timezone";

export function ProfileSection() {
  const t = useMessages("settings");
  const { workspaceId } = useWorkspaceAccess();
  const { me } = useSession();
  const people = useApiQuery("getPeople", { workspaceId });
  const [editing, setEditing] = useState<Key | null>(null);

  if (people.isPending) return <SectionLoading />;
  if (people.isError) {
    return (
      <SectionError title={t("profile.failed")} error={people.error} onRetry={() => void people.refetch()} />
    );
  }
  const mine = people.data.find((person) => person.userId === me?.user.id);
  if (mine === undefined) {
    return (
      <SectionError title={t("profile.failed")} error={undefined} onRetry={() => void people.refetch()} />
    );
  }
  return (
    <Group>
      <IdentityRow
        tile={
          <Avatar
            aria-hidden
            className="settings-face"
            name={mine.name}
            src={mine.avatarUrl ?? mine.image ?? undefined}
            size="lg"
          />
        }
        name={mine.name}
        nameAs="h3"
        description={mine.email}
        onClick={() => setEditing("name")}
        trailing="chevron"
      />
      <Row
        kind="property"
        title={t("profile.handle")}
        value={`@${mine.handle}`}
        onClick={() => setEditing("handle")}
        trailing="chevron"
      />
      <Row
        kind="property"
        title={t("profile.timezone")}
        value={mine.timezone ?? t("profile.timezoneWorkspace")}
        onClick={() => setEditing("timezone")}
        trailing="chevron"
      />
      {editing !== null && (
        <Editor
          key={editing}
          field={editing}
          workspaceId={workspaceId}
          person={mine}
          onClose={() => setEditing(null)}
        />
      )}
    </Group>
  );
}

/** One value's editor. A change typed while the save is on its way keeps the dialog open with it. */
function Editor({
  field,
  workspaceId,
  person,
  onClose,
}: {
  field: Key;
  workspaceId: string;
  person: Person;
  onClose: () => void;
}) {
  const t = useMessages("settings");
  const { session } = useRuntime();
  const outcome = useOutcome();
  const describe = useErrorMessage("settings");
  const initial = field === "timezone" ? (person.timezone ?? "") : person[field];
  const [value, setValue] = useState(initial);
  const latest = useRef(value);
  latest.current = value;
  const save = useApiMutation("updateMe", {
    invalidates: () => [
      { method: "getPeople", args: { workspaceId } },
      { method: "listMembers", args: { workspaceId } },
    ],
  });
  const handle = value.trim().toLowerCase();
  const timezone = value.trim();
  const error =
    field === "name" && value.trim() === ""
      ? t("profile.nameRequired")
      : field === "handle" && !HANDLE.test(handle)
        ? t("profile.handleInvalid")
        : field === "timezone" && timezone !== "" && !isTimeZone(timezone)
          ? t("general.timezoneInvalid")
          : undefined;
  const handleTaken = isApiError(save.error) && save.error.rawCode === "handle.taken";

  const submit = () => {
    const typed = value;
    const body =
      field === "name"
        ? { name: value.trim() }
        : field === "handle"
          ? { handle }
          : { timezone: timezone === "" ? null : timezone };
    save.mutate(
      { workspaceId, body },
      {
        onSuccess: async () => {
          // The account menu shows the name from the session.
          if (field === "name" && value.trim() !== person.name) await session.load(true);
          outcome.done(t("profile.saved"));
          // What was typed while this was saving stays open, to be saved in turn.
          if (latest.current === typed) onClose();
        },
      },
    );
  };

  return (
    <EditDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t(`profile.edit.${field}`)}
      onSubmit={submit}
      saving={save.isPending}
      invalid={error !== undefined || value === initial}
      error={
        save.isError
          ? {
              title: t("profile.saveFailed"),
              body: handleTaken ? t("profile.handleTaken", { handle }) : describe(save.error),
            }
          : undefined
      }
    >
      {field === "name" && (
        <Field label={t("profile.name")} error={error}>
          <Input
            value={value}
            maxLength={NAME_MAX}
            autoComplete="name"
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      )}
      {field === "handle" && (
        <Field label={t("profile.handle")} hint={t("profile.handleHint")} error={error}>
          <Input
            mono
            value={value}
            maxLength={32}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      )}
      {field === "timezone" && (
        <>
          <Field label={t("profile.timezone")} hint={t("profile.timezoneHint")} error={error}>
            <Input
              value={value}
              maxLength={64}
              autoComplete="off"
              list="profile-time-zones"
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
          <datalist id="profile-time-zones">
            {timeZones().map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </>
      )}
    </EditDialog>
  );
}
