// The versions of a process, newest first, as rows; the one picked (`?panel=versions&version=n`, the newest by
// default) shows who published it, why and what it holds. It can be opened into the editor as the working copy,
// or restored, which publishes it again as the next version, puts the saved draft away and makes the restored
// spec the editor's. Only a person who may change the process opens or restores one, and the screen asks first
// when either would replace changes not saved.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process, ProcessVersion } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  GroupLabel,
  Row,
  Textarea,
} from "@vanr/ui";
import { type ReactElement, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { processKeys, useDateTime, useOutcome, useSpecSummary } from "./shared.tsx";
import { type ProcessSpec, readSpec } from "./spec.ts";

export function VersionsPanel({
  workspaceId,
  process,
  versions,
  picked,
  link,
  changeable,
  onOpen,
  beforeRestore,
  onRestored,
}: {
  workspaceId: string;
  process: Process;
  versions: readonly ProcessVersion[];
  /** The version the address picks; the newest when null or not there. */
  picked: number | null;
  /** The link that picks a version. */
  link: (n: number) => ReactElement;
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
  const date = useDateTime();
  const summarize = useSpecSummary();
  const newest = [...versions].sort((a, b) => b.n - a.n);
  const [restoring, setRestoring] = useState(false);
  const shown = newest.find((each) => each.n === picked)?.n ?? newest[0]?.n ?? null;
  const version = useApiQuery(
    "getProcessVersion",
    shown === null ? undefined : { workspaceId, processId: process.id, n: String(shown) },
    { enabled: shown !== null },
  );
  const detail = version.data;
  const spec = readSpec(detail?.spec);

  if (newest.length === 0)
    return (
      <>
        <GroupLabel>{t("versions.title")}</GroupLabel>
        <p className="processes__empty">{t("versions.none")}</p>
      </>
    );
  return (
    <section className="processes__versions" aria-label={t("versions.title")}>
      <Group label={t("versions.title")}>
        {newest.map((each) => (
          <Row
            key={each.n}
            title={t("versions.version", { n: each.n })}
            detail={each.note ?? undefined}
            value={each.n === process.version ? t("versions.current") : date(each.createdAt)}
            valueTone={each.n === process.version ? "strong" : "muted"}
            {...(each.n === shown ? { className: "processes__picked" } : { link: link(each.n) })}
          />
        ))}
      </Group>
      {detail !== undefined && (
        <article className="processes__version" aria-label={t("versions.version", { n: detail.n })}>
          <Group label={t("versions.version", { n: detail.n })}>
            <Row kind="property" title={t("versions.publishedAt")} value={date(detail.createdAt)} />
            {detail.restoredFrom !== null && (
              <Row
                kind="property"
                title={t("versions.restored")}
                value={t("versions.version", { n: detail.restoredFrom })}
              />
            )}
            {detail.note !== null && <p className="processes__field-row processes__note">{detail.note}</p>}
            {spec !== null && <Row kind="property" title={t("versions.size")} value={summarize(spec)} />}
            {changeable && (
              <GroupActions>
                <Button
                  variant="quiet"
                  disabled={spec === null || detail.n === process.version}
                  onClick={() => beforeRestore(detail.n, () => setRestoring(true))}
                >
                  {t("versions.restore")}
                </Button>
                <Button
                  variant="quiet"
                  disabled={spec === null}
                  onClick={() => spec !== null && onOpen(spec, detail.n)}
                >
                  {t("versions.open")}
                </Button>
              </GroupActions>
            )}
          </Group>
          {spec !== null && spec.steps.length > 0 && (
            <Group label={t("versions.steps", { n: detail.n })}>
              {spec.steps.map((step, index) => (
                <Row
                  key={step.id}
                  leading={<span className="processes__step-n">{index + 1}</span>}
                  title={step.title || step.id}
                  value={t(`kind.${step.kind}`)}
                />
              ))}
            </Group>
          )}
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
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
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
