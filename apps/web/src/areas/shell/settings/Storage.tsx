// Where the workspace keeps its files: on this server, or in an S3-compatible bucket of its own.
// The rows show where they go; the editor they open chooses, and tests a bucket before it is saved
// (the server tests it again on save). The files already on the server can be copied to the bucket.
// Only someone who may configure the workspace opens this section; the settings frame shows the
// others why they can't.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { S3Input, StorageConfig, StorageTestResult } from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Meter,
  Radio,
  RadioGroup,
  Row,
  StatusBadge,
} from "@vanr/ui";
import { useRef, useState } from "react";
import { z } from "zod";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import {
  EditDialog,
  SectionError,
  SectionLoading,
  useOutcome,
  useWorkspaceAccess,
  useWorkspaceSummary,
  WorkspaceTile,
} from "./shared.tsx";

// The server's limits (routes/integrations.ts, s3Input).
const LIMIT = { endpoint: 500, region: 64, bucketMin: 3, bucketMax: 63, prefix: 200, key: 200 } as const;
/** How often the copy to the bucket is checked while it runs. */
const MIGRATION_POLL_MS = 1500;

type Kind = StorageConfig["kind"];
type Form = Required<Pick<S3Input, "endpoint" | "region" | "bucket" | "pathAddressing">> & {
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
};

/**
 * Whether the keys the form holds are enough. Without saved keys both are needed; with saved keys
 * both may stay empty (the saved pair is kept), but one alone is refused, since the server would
 * silently keep the old pair.
 */
function keysState(saved: boolean, form: Pick<Form, "accessKeyId" | "secretAccessKey">) {
  const key = form.accessKeyId.trim() !== "";
  const secret = form.secretAccessKey.trim() !== "";
  const half = key !== secret;
  return { half, missing: saved ? half : !key || !secret };
}

const StepFailures = z.object({
  steps: z.array(z.object({ step: z.string(), ok: z.boolean(), error: z.string().optional() })),
});

export function StorageSection() {
  const t = useMessages("settings");
  const { workspaceId } = useWorkspaceAccess();
  const storage = useApiQuery(
    "getStorage",
    { workspaceId },
    {
      refetchInterval: (query) =>
        query.state.data?.transfer?.status === "running" ? MIGRATION_POLL_MS : false,
    },
  );
  if (storage.isPending) return <SectionLoading />;
  if (storage.isError) {
    return (
      <SectionError
        title={t("storage.failed")}
        error={storage.error}
        onRetry={() => void storage.refetch()}
      />
    );
  }
  return <Overview workspaceId={workspaceId} current={storage.data} />;
}

function Overview({ workspaceId, current }: { workspaceId: string; current: StorageConfig }) {
  const t = useMessages("settings");
  const workspace = useWorkspaceSummary();
  const [editing, setEditing] = useState(false);
  const edit = { onClick: () => setEditing(true), trailing: "chevron" as const };
  return (
    <>
      <Group>
        <IdentityRow
          tile={<WorkspaceTile name={workspace.name} logo={workspace.logo} />}
          name={workspace.name}
          nameAs="h3"
          description={t("storage.lead")}
        />
        <Row
          kind="property"
          title={t("storage.where")}
          value={t(current.kind === "s3" ? "storage.kind.s3Short" : "storage.kind.builtin")}
          {...edit}
        />
        {current.s3 !== null && current.kind === "s3" && (
          <>
            <Row
              kind="property"
              title={t("storage.s3.bucket")}
              value={
                current.s3.prefix === null ? current.s3.bucket : `${current.s3.bucket}/${current.s3.prefix}`
              }
              {...edit}
            />
            <Row kind="property" title={t("storage.s3.endpoint")} value={current.s3.endpoint} {...edit} />
            <Row
              kind="property"
              title={t("storage.s3.keys")}
              value={t("storage.s3.keysPreview", {
                key: current.s3.accessKeyIdPreview,
                secret: current.s3.secretPreview,
              })}
              {...edit}
            />
          </>
        )}
      </Group>
      {current.kind === "s3" && <Copy workspaceId={workspaceId} transfer={current.transfer} />}
      {editing && <Editor workspaceId={workspaceId} current={current} onClose={() => setEditing(false)} />}
    </>
  );
}

/** Chooses where new files go, and tests and saves a bucket. Saving closes it. */
function Editor({
  workspaceId,
  current,
  onClose,
}: {
  workspaceId: string;
  current: StorageConfig;
  onClose: () => void;
}) {
  const t = useMessages("settings");
  const outcome = useOutcome();
  const describe = useErrorMessage("settings");
  const [kind, setKind] = useState<Kind | null>(null);
  const [draft, setDraft] = useState<Form | null>(null);
  const [test, setTest] = useState<StorageTestResult | null>(null);
  const latest = useRef({ draft, kind });
  latest.current = { draft, kind };
  const refresh = () => [{ method: "getStorage" as const, args: { workspaceId } }];
  const runTest = useApiMutation("testStorage");
  const save = useApiMutation("setStorage", { invalidates: refresh });

  const chosen = kind ?? current.kind;
  const form: Form = draft ?? {
    endpoint: current.s3?.endpoint ?? "",
    region: current.s3?.region ?? "",
    bucket: current.s3?.bucket ?? "",
    prefix: current.s3?.prefix ?? "",
    pathAddressing: current.s3?.pathAddressing ?? false,
    accessKeyId: "",
    secretAccessKey: "",
  };
  const set = (patch: Partial<Form>) => {
    setDraft({ ...form, ...patch });
    // A changed form makes the last test say nothing about it.
    setTest(null);
    runTest.reset();
    // A save on its way keeps its state: its answer still has to arrive and say how it went.
    if (!save.isPending) save.reset();
  };
  const bucketLength = form.bucket.trim().length;
  const bucketError =
    bucketLength > 0 && bucketLength < LIMIT.bucketMin
      ? t("storage.s3.bucketInvalid", { min: LIMIT.bucketMin, max: LIMIT.bucketMax })
      : undefined;
  const endpointError =
    draft !== null && form.endpoint.trim() === "" ? t("storage.s3.endpointRequired") : undefined;
  const keys = keysState(current.s3 !== null, form);
  const ready = form.endpoint.trim() !== "" && bucketLength >= LIMIT.bucketMin && !keys.missing;
  const input = (): S3Input => ({
    endpoint: form.endpoint.trim(),
    region: form.region.trim(),
    bucket: form.bucket.trim(),
    prefix: form.prefix.trim() === "" ? null : form.prefix.trim(),
    pathAddressing: form.pathAddressing,
    ...(form.accessKeyId.trim() !== "" && { accessKeyId: form.accessKeyId.trim() }),
    ...(form.secretAccessKey.trim() !== "" && { secretAccessKey: form.secretAccessKey.trim() }),
  });
  // A save the bucket refused carries the steps of the server's own test, and speaks over an earlier
  // test that passed (without steps, the error below says why).
  const refused = isApiError(save.error) && save.error.rawCode === "storage.bucket_check_failed";
  const refusedSteps = refused ? StepFailures.safeParse(save.error?.params).data?.steps : undefined;
  const shownTest: StorageTestResult | null = !refused
    ? test
    : refusedSteps === undefined
      ? null
      : { ok: false, steps: refusedSteps.map(stepOf) };
  const unchanged = chosen === current.kind && (chosen === "builtin" || draft === null);

  const submit = () => {
    const sent = { draft, kind };
    save.mutate(
      { workspaceId, body: chosen === "s3" ? { kind: "s3", s3: input() } : { kind: "builtin" } },
      {
        onSuccess: () => {
          outcome.done(t(chosen === "s3" ? "storage.savedBucket" : "storage.savedBuiltin"));
          // What was changed while this was saving stays open, to be saved in turn.
          if (latest.current.draft === sent.draft && latest.current.kind === sent.kind) onClose();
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
      title={t("storage.where")}
      size="lg"
      onSubmit={submit}
      saving={save.isPending}
      invalid={chosen === "s3" ? !ready : unchanged}
      footer={
        chosen === "s3" && (
          <Button
            variant="quiet"
            loading={runTest.isPending}
            disabled={!ready}
            onClick={() =>
              runTest.mutate({ workspaceId, body: input() }, { onSuccess: (result) => setTest(result) })
            }
          >
            {t("storage.check.run")}
          </Button>
        )
      }
      error={
        save.isError && refusedSteps === undefined
          ? { title: t("storage.saveFailed"), body: describe(save.error) }
          : runTest.isError
            ? { title: t("storage.check.error"), body: describe(runTest.error) }
            : undefined
      }
    >
      <RadioGroup
        aria-label={t("storage.where")}
        value={chosen}
        onValueChange={(value) => {
          setKind(value === "s3" ? "s3" : "builtin");
          if (!save.isPending) save.reset();
        }}
      >
        <Radio value="builtin" label={t("storage.kind.builtin")} hint={t("storage.kind.builtinHint")} />
        <Radio value="s3" label={t("storage.kind.s3")} hint={t("storage.kind.s3Hint")} />
      </RadioGroup>
      {chosen === "s3" && (
        <div className="storage-grid">
          <Field label={t("storage.s3.endpoint")} error={endpointError} required>
            <Input
              value={form.endpoint}
              maxLength={LIMIT.endpoint}
              placeholder="https://s3.us-east-1.amazonaws.com"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set({ endpoint: event.target.value })}
            />
          </Field>
          <Field label={t("storage.s3.region")}>
            <Input
              value={form.region}
              maxLength={LIMIT.region}
              autoComplete="off"
              onChange={(event) => set({ region: event.target.value })}
            />
          </Field>
          <Field label={t("storage.s3.bucket")} error={bucketError} required>
            <Input
              value={form.bucket}
              maxLength={LIMIT.bucketMax}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set({ bucket: event.target.value })}
            />
          </Field>
          <Field label={t("storage.s3.prefix")} hint={t("storage.s3.prefixHint")}>
            <Input
              value={form.prefix}
              maxLength={LIMIT.prefix}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set({ prefix: event.target.value })}
            />
          </Field>
          <Field label={t("storage.s3.accessKeyId")}>
            <Input
              mono
              value={form.accessKeyId}
              maxLength={LIMIT.key}
              autoComplete="off"
              spellCheck={false}
              placeholder={current.s3?.accessKeyIdPreview}
              onChange={(event) => set({ accessKeyId: event.target.value })}
            />
          </Field>
          <Field label={t("storage.s3.secretAccessKey")}>
            <Input
              mono
              type="password"
              value={form.secretAccessKey}
              maxLength={LIMIT.key}
              autoComplete="off"
              placeholder={current.s3?.secretPreview}
              onChange={(event) => set({ secretAccessKey: event.target.value })}
            />
          </Field>
          <p className="page__muted storage-grid__wide">
            {current.s3 === null
              ? t("storage.s3.keysNeeded")
              : keys.half
                ? t("storage.s3.keysBoth")
                : t("storage.s3.keysSaved", {
                    key: current.s3.accessKeyIdPreview,
                    secret: current.s3.secretPreview,
                  })}
          </p>
          <div className="storage-grid__wide">
            <Checkbox
              label={t("storage.s3.pathAddressing")}
              hint={t("storage.s3.pathAddressingHint")}
              checked={form.pathAddressing}
              onCheckedChange={(checked) => set({ pathAddressing: checked === true })}
            />
          </div>
        </div>
      )}
      {shownTest !== null && <TestReport result={shownTest} />}
    </EditDialog>
  );
}

/** The files already on this server, copied to the bucket: how far the copy got, and a start. */
function Copy({ workspaceId, transfer }: { workspaceId: string; transfer: StorageConfig["transfer"] }) {
  const t = useMessages("settings");
  const outcome = useOutcome();
  const migrate = useApiMutation("migrateStorage", {
    invalidates: () => [{ method: "getStorage" as const, args: { workspaceId } }],
  });
  return (
    <Group label={t("storage.copyTitle")}>
      {transfer === null ? (
        <Row kind="property" title={t("storage.copyLead")} />
      ) : (
        <Row
          kind="property"
          title={
            <span role="status">
              {t(`storage.copy.${transfer.status}`, { copied: transfer.copied, total: transfer.total })}
            </span>
          }
          {...(transfer.status === "failed" &&
            transfer.error !== null && {
              // The provider's own words: cut to the row, whole on hover.
              detail: (
                <span title={transfer.error}>{t("storage.copyDetail", { error: transfer.error })}</span>
              ),
            })}
          value={
            <Meter
              value={transfer.copied}
              max={Math.max(transfer.total, 1)}
              label={t("storage.copyBar")}
              valueText={t("storage.copyCount", { copied: transfer.copied, total: transfer.total })}
            />
          }
        />
      )}
      {/* While the copy runs its row says so; the button comes back when it ends. */}
      {transfer?.status !== "running" && (
        <GroupActions>
          <Button
            variant="quiet"
            loading={migrate.isPending}
            onClick={() =>
              migrate.mutate(
                { workspaceId },
                { onSuccess: () => outcome.done(t("storage.copyStarted")), onError: outcome.failed },
              )
            }
          >
            {t(transfer?.status === "failed" ? "storage.copyAgain" : "storage.copyStart")}
          </Button>
        </GroupActions>
      )}
    </Group>
  );
}

const STEPS = ["write", "read", "list", "delete"] as const;
const stepOf = (raw: { step: string; ok: boolean; error?: string | undefined }) => ({
  step: STEPS.find((step) => step === raw.step) ?? "write",
  ok: raw.ok,
  ...(raw.error !== undefined && { error: raw.error }),
});

function TestReport({ result }: { result: StorageTestResult }) {
  const t = useMessages("settings");
  return (
    <Callout
      tone={result.ok ? "success" : "danger"}
      role="status"
      title={t(result.ok ? "storage.check.passed" : "storage.check.failed")}
    >
      <ul className="storage-steps" aria-label={t("storage.check.steps")}>
        {result.steps.map((step) => (
          <li key={step.step}>
            <StatusBadge
              status={step.ok ? "done" : "failed"}
              label={t(step.ok ? "storage.check.stepPassed" : "storage.check.stepFailed", {
                step: t(`storage.check.step.${step.step}`),
              })}
            />
            {/* The provider's own words, in its own language: shown as a detail. */}
            {step.error !== undefined && <code className="storage-steps__detail">{step.error}</code>}
          </li>
        ))}
      </ul>
    </Callout>
  );
}
