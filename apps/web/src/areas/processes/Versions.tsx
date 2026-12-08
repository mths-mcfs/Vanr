// The versions of a process, newest first. Picking one shows who published it, why and what it holds; it can be
// opened into the editor as the working copy, or restored, which publishes it again as the next version, puts
// the saved draft away and makes the restored spec the editor's. Only a person who may change the process
// opens or restores one, and the screen asks first when either would replace changes not saved.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process, ProcessVersion } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, Field, Textarea } from "@vanr/ui";
import { useId, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { processKeys, useDateTime, useOutcome, useSpecSummary } from "./shared.tsx";
import { type ProcessSpec, readSpec } from "./spec.ts";

export function VersionsPanel({
  workspaceId,
  process,
  versions,
  changeable,
  onOpen,
  beforeRestore,
  onRestored,
}: {
  workspaceId: string;
  process: Process;
  versions: readonly ProcessVersion[];
  /** Whether the person may change the process: a lead or an admin, while it is not archived. */
  changeable: boolean;
  /** Makes a version's spec the working copy. */
  onOpen: (spec: ProcessSpec, n: number) => void;
  /** Goes on to restore version `n` once the screen has asked about changes not saved, if there are any. */
  beforeRestore: (n: number, proceed: () => void) => void;
  /** A version was restored: its spec is now what runs use, with no draft over it. */
  onRestored: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const id = useId();
  const date = useDateTime();
  const summarize = useSpecSummary();
  const newest = [...versions].sort((a, b) => b.n - a.n);
  const [picked, setPicked] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const shown = picked ?? newest[0]?.n ?? null;
  const version = useApiQuery(
    "getProcessVersion",
    shown === null ? undefined : { workspaceId, processId: process.id, n: String(shown) },
    { enabled: shown !== null },
  );
  const detail = version.data;
  const spec = readSpec(detail?.spec);

  if (newest.length === 0) return <p className="page__muted">{t("versions.none")}</p>;
  return (
    <section className="processes__versions" aria-label={t("versions.title")}>
      <Field label={t("versions.pick")} controlId={`${id}-version`}>
        <select
          id={`${id}-version`}
          className="processes__select"
          value={shown === null ? "" : String(shown)}
          onChange={(event) => setPicked(Number(event.target.value))}
        >
          {newest.map((each) => (
            <option key={each.n} value={String(each.n)}>
              {each.n === process.version
                ? t("versions.optionCurrent", { n: each.n, when: date(each.createdAt) })
                : t("versions.option", { n: each.n, when: date(each.createdAt) })}
            </option>
          ))}
        </select>
      </Field>
      {detail !== undefined && (
        <article className="processes__card" aria-label={t("versions.version", { n: detail.n })}>
          <h3 className="processes__card-title">
            {t("versions.version", { n: detail.n })}
            {detail.n === process.version && (
              <span className="processes__entry">{t("versions.current")}</span>
            )}
          </h3>
          <p className="processes__meta">
            {t("versions.published", { when: date(detail.createdAt) })}
            {detail.restoredFrom !== null && ` · ${t("versions.restoredFrom", { n: detail.restoredFrom })}`}
          </p>
          {detail.note !== null && <p>{detail.note}</p>}
          {spec !== null && (
            <>
              <p className="processes__meta">{summarize(spec)}</p>
              <ol className="processes__draft-steps" aria-label={t("versions.steps", { n: detail.n })}>
                {spec.steps.map((step) => (
                  <li key={step.id}>
                    {step.title} <span className="processes__kind">{t(`kind.${step.kind}`)}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
          <div className="processes__row">
            <Button
              disabled={!changeable || spec === null}
              onClick={() => spec !== null && onOpen(spec, detail.n)}
            >
              {t("versions.open")}
            </Button>
            <Button
              disabled={!changeable || spec === null || detail.n === process.version}
              onClick={() => beforeRestore(detail.n, () => setRestoring(true))}
            >
              {t("versions.restore")}
            </Button>
          </div>
        </article>
      )}
      {restoring && detail !== undefined && spec !== null && (
        <RestoreDialog
          workspaceId={workspaceId}
          process={process}
          n={detail.n}
          onClose={() => setRestoring(false)}
          onRestored={() => onRestored(spec)}
        />
      )}
    </section>
  );
}

function RestoreDialog({
  workspaceId,
  process,
  n,
  onClose,
  onRestored,
}: {
  workspaceId: string;
  process: Process;
  n: number;
  onClose: () => void;
  onRestored: () => void;
}) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const outcome = useOutcome(workspaceId, process.id);
  const [note, setNote] = useState("");
  const restore = useApiMutation("restoreProcessVersion", {
    invalidates: () => processKeys(workspaceId, process.id),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("restore.title", { n })}
        description={t("restore.intro", { n, next: (process.version ?? 0) + 1 })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button onClick={onClose}>{common("action.cancel")}</Button>
            <Button
              variant="primary"
              loading={restore.isPending}
              onClick={() =>
                restore.mutate(
                  {
                    workspaceId,
                    processId: process.id,
                    n: String(n),
                    body: { note: note.trim() === "" ? null : note.trim() },
                  },
                  {
                    onSuccess: (result) => {
                      outcome.done(t("restore.done", { n, next: result.version.n }));
                      onRestored();
                      onClose();
                    },
                  },
                )
              }
            >
              {t("restore.confirm")}
            </Button>
          </>
        }
      >
        <Field label={t("publish.note")} hint={t("publish.note.hint")}>
          <Textarea rows={3} maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
        </Field>
        {restore.isError && (
          <Callout tone="danger" role="alert">
            {outcome.describe(restore.error)}
          </Callout>
        )}
      </DialogContent>
    </Dialog>
  );
}
