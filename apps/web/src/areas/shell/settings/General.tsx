// The workspace's name, the context its agents read and its time zone, and the approval reviewer.
// Every member can read them; only someone who may configure the workspace can change them. Each
// value is a row that opens its own small editor.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { WorkspaceSettings } from "@vanr/contract";
import { Field, Group, IdentityRow, Input, Row, SwitchRow, Textarea } from "@vanr/ui";
import { useId, useRef, useState } from "react";
import { useRuntime } from "../../../app/context.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import {
  EditDialog,
  isTimeZone,
  SectionError,
  SectionLoading,
  timeZones,
  useOutcome,
  useWorkspaceAccess,
  useWorkspaceSummary,
  WorkspaceTile,
} from "./shared.tsx";

// The server's limits (routes/workspaces.ts).
const NAME_MAX = 80;
const CONTEXT_MAX = 20_000;
const TIMEZONE_MAX = 64;
/** The context shows how much is left once it is this close to the limit. */
const CONTEXT_WARN = Math.floor(CONTEXT_MAX * 0.8);

type Key = "name" | "context" | "timezone";

export function GeneralSection() {
  const t = useMessages("settings");
  const { workspaceId, may } = useWorkspaceAccess();
  const settings = useApiQuery("getSettings", { workspaceId });

  if (settings.isPending) return <SectionLoading />;
  if (settings.isError) {
    return (
      <SectionError
        title={t("general.failed")}
        error={settings.error}
        onRetry={() => void settings.refetch()}
      />
    );
  }
  const editable = may("configure");
  return (
    <>
      <Workspace workspaceId={workspaceId} saved={settings.data} editable={editable} />
      <Reviewer workspaceId={workspaceId} on={settings.data.approvalReviewer} editable={editable} />
    </>
  );
}

/** The first line of the context, for its row. */
function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function Workspace({
  workspaceId,
  saved,
  editable,
}: {
  workspaceId: string;
  saved: WorkspaceSettings;
  editable: boolean;
}) {
  const t = useMessages("settings");
  const { role } = useWorkspaceAccess();
  const { logo } = useWorkspaceSummary();
  const [editing, setEditing] = useState<Key | null>(null);
  const open = (key: Key) => (editable ? () => setEditing(key) : undefined);
  const context = firstLine(saved.context);
  return (
    <Group>
      <IdentityRow
        tile={<WorkspaceTile name={saved.name} logo={logo} />}
        name={saved.name}
        nameAs="h3"
        description={editable ? t(`general.you.${role}`) : t("general.readOnly")}
        onClick={open("name")}
        trailing={editable ? "chevron" : undefined}
      />
      <Row
        kind="property"
        title={t("general.context")}
        detail={context === "" ? t("general.contextEmpty") : context}
        // Someone who may only read opens it too: the row shows the first line, the dialog the rest.
        onClick={() => setEditing("context")}
        trailing="chevron"
      />
      <Row
        kind="property"
        title={t("general.timezone")}
        value={saved.timezone}
        onClick={open("timezone")}
        trailing={editable ? "chevron" : undefined}
      />
      {editing !== null && (
        <Editor
          key={editing}
          field={editing}
          workspaceId={workspaceId}
          saved={saved}
          editable={editable}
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
  saved,
  editable,
  onClose,
}: {
  field: Key;
  workspaceId: string;
  saved: WorkspaceSettings;
  editable: boolean;
  onClose: () => void;
}) {
  const t = useMessages("settings");
  const { session } = useRuntime();
  const outcome = useOutcome();
  const describe = useErrorMessage("settings");
  const [value, setValue] = useState(saved[field]);
  const latest = useRef(value);
  latest.current = value;
  const save = useApiMutation("updateSettings", {
    invalidates: () => [
      { method: "getSettings", args: { workspaceId } },
      { method: "getWorkspace", args: { workspaceId } },
    ],
  });
  const error =
    field === "name" && value.trim() === ""
      ? t("general.nameRequired")
      : field === "timezone" && !isTimeZone(value)
        ? t("general.timezoneInvalid")
        : undefined;

  const submit = () => {
    const typed = value;
    const sent = field === "name" ? value.trim() : value;
    const body =
      field === "name" ? { name: sent } : field === "context" ? { context: sent } : { timezone: sent };
    save.mutate(
      { workspaceId, body },
      {
        onSuccess: async () => {
          // The frame shows the workspace's name from the session.
          if (field === "name" && sent !== saved.name) await session.load(true);
          outcome.done(t("general.saved"));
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
      title={t(`general.edit.${field}`)}
      size={field === "context" ? "lg" : "sm"}
      {...(editable && { onSubmit: submit })}
      saving={save.isPending}
      invalid={error !== undefined || value === saved[field]}
      error={save.isError ? { title: t("general.saveFailed"), body: describe(save.error) } : undefined}
    >
      {field === "name" && (
        <Field label={t("general.name")} error={error}>
          <Input value={value} maxLength={NAME_MAX} onChange={(event) => setValue(event.target.value)} />
        </Field>
      )}
      {field === "context" && (
        <Field
          label={t("general.context")}
          hint={
            value.length >= CONTEXT_WARN
              ? t("general.contextLeft", { count: CONTEXT_MAX - value.length })
              : t("general.contextHint")
          }
        >
          <Textarea
            rows={12}
            value={value}
            maxLength={CONTEXT_MAX}
            readOnly={!editable}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      )}
      {field === "timezone" && (
        <>
          <Field label={t("general.timezone")} hint={t("general.timezoneHint")} error={error}>
            <Input
              value={value}
              maxLength={TIMEZONE_MAX}
              autoComplete="off"
              list="settings-time-zones"
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
          <datalist id="settings-time-zones">
            {timeZones().map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </>
      )}
    </EditDialog>
  );
}

/** A small model decides the risk-flagged approval requests for the person. Off by default. */
function Reviewer({ workspaceId, on, editable }: { workspaceId: string; on: boolean; editable: boolean }) {
  const t = useMessages("settings");
  const outcome = useOutcome();
  const hint = useId();
  const save = useApiMutation("updateSettings", {
    invalidates: () => [{ method: "getSettings", args: { workspaceId } }],
  });
  return (
    <>
      <Group label={t("general.approvals")}>
        <SwitchRow
          title={t("general.reviewer")}
          aria-describedby={hint}
          checked={on}
          disabled={!editable || save.isPending}
          onCheckedChange={(next) =>
            save.mutate(
              { workspaceId, body: { approvalReviewer: next } },
              {
                onSuccess: () => outcome.done(t(next ? "general.reviewerOn" : "general.reviewerOff")),
                onError: outcome.failed,
              },
            )
          }
        />
      </Group>
      <p className="settings-note" id={hint}>
        {t("general.reviewerHint")}
      </p>
    </>
  );
}
