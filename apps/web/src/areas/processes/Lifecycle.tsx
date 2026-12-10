// Publishing a draft as the next version, with an optional note, and starting a run of the published version
// with an input, live or as a dry run, optionally with a key that keeps a repeat from starting a second run.
// A publish that saves first goes on only while its dialog is still open: closing it while the save is under
// way leaves the draft saved and unpublished.
import { useApiMutation } from "@vanr/client/react";
import type { Process, ProcessRunMode } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, Field, Input, Radio, RadioGroup, Textarea } from "@vanr/ui";
import { useEffect, useRef, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { processKeys, readJsonObject, useOutcome } from "./shared.tsx";

const NOTE_MAX = 500;
const KEY_MAX = 200;

export function PublishDialog({
  workspaceId,
  process,
  saveFirst,
  onClose,
}: {
  workspaceId: string;
  process: Process;
  /** Saves unsaved edits; the publish goes on only if it resolves true. */
  saveFirst: (() => Promise<boolean>) | null;
  onClose: (published: boolean) => void;
}) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const outcome = useOutcome(workspaceId, process.id);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const publish = useApiMutation("publishProcess", {
    invalidates: () => processKeys(workspaceId, process.id),
  });
  const next = (process.version ?? 0) + 1;
  // Set once the dialog is closed or gone: a save still under way then publishes nothing.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const close = (published: boolean) => {
    closed.current = true;
    onClose(published);
  };

  const confirm = async () => {
    if (saveFirst !== null) {
      setSaving(true);
      const saved = await saveFirst();
      if (closed.current) return;
      setSaving(false);
      if (!saved) return;
    }
    publish.mutate(
      { workspaceId, processId: process.id, body: { note: note.trim() === "" ? null : note.trim() } },
      {
        onSuccess: (result) => {
          outcome.done(t("publish.done", { n: result.version.n }));
          close(true);
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close(false)}>
      <DialogContent
        title={t("publish.title", { n: next })}
        description={t("publish.intro")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={() => close(false)}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" loading={saving || publish.isPending} onClick={() => void confirm()}>
              {saveFirst === null ? t("publish.confirm") : t("publish.saveAndConfirm")}
            </Button>
          </>
        }
      >
        <Field label={t("publish.note")} hint={t("publish.note.hint")}>
          <Textarea
            rows={3}
            maxLength={NOTE_MAX}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
        {publish.isError && (
          <Callout tone="danger" role="alert">
            {outcome.describe(publish.error)}
          </Callout>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function StartRunDialog({
  workspaceId,
  process,
  onClose,
}: {
  workspaceId: string;
  process: Process;
  onClose: () => void;
}) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const outcome = useOutcome(workspaceId, process.id);
  const go = useGo();
  const [input, setInput] = useState("{}");
  const [mode, setMode] = useState<ProcessRunMode>("live");
  const [key, setKey] = useState("");
  const start = useApiMutation("startProcessRun", {
    invalidates: () => [{ method: "listProcessRuns", args: { workspaceId, processId: process.id } }],
  });
  const parsed = readJsonObject(input);

  const confirm = () => {
    if (!parsed.ok) return;
    start.mutate(
      {
        workspaceId,
        processId: process.id,
        body: { input: parsed.value, mode, ...(key.trim() === "" ? {} : { dedupeKey: key.trim() }) },
      },
      {
        onSuccess: (result) => {
          outcome.done(result.duplicate ? t("start.duplicate") : t("start.done"));
          onClose();
          void go("processRun", { workspaceId, processId: process.id, runId: result.run.id });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("start.title")}
        description={t("start.intro", { n: process.version ?? 0 })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" loading={start.isPending} disabled={!parsed.ok} onClick={confirm}>
              {t("start.confirm")}
            </Button>
          </>
        }
      >
        <div className="processes__form">
          <Field
            label={t("start.input")}
            hint={t("json.hint")}
            error={parsed.ok ? undefined : t("field.json.invalid")}
          >
            <Textarea
              mono
              rows={4}
              spellCheck={false}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </Field>
          <Field label={t("start.mode")}>
            <RadioGroup
              value={mode}
              onValueChange={(value: string) => setMode(value === "dry_run" ? "dry_run" : "live")}
            >
              <Radio value="live" label={t("mode.live")} hint={t("mode.live.hint")} />
              <Radio value="dry_run" label={t("mode.dry_run")} hint={t("mode.dry_run.hint")} />
            </RadioGroup>
          </Field>
          <Field label={t("start.key")} hint={t("start.key.hint")}>
            <Input mono maxLength={KEY_MAX} value={key} onChange={(event) => setKey(event.target.value)} />
          </Field>
          {start.isError && (
            <Callout tone="danger" role="alert">
              {outcome.describe(start.error)}
            </Callout>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
