// Workspace AI providers and API credentials: list active and revoked keys across all 11 supported
// providers (including custom OpenAI-compatible servers like Ollama and LM Studio), set the workspace's
// primary credential, rotate keys or update custom model catalogs, and revoke or permanently remove entries.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import {
  CREDENTIAL_PROVIDERS,
  type Credential,
  type CredentialProvider,
  type CustomModelSpec,
  can,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Chip,
  ConfirmDialog,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Group,
  Input,
  Select,
  SelectItem,
} from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { PartError, PartLoading, useAgentRights, useOutcome } from "./shared.tsx";

const LABEL_MAX = 60;
const API_KEY_MIN = 10;
const API_KEY_MAX = 400;
const BASE_URL_MAX = 500;
const MODEL_ID_MAX = 120;
const MODEL_LABEL_MAX = 120;
const CONTEXT_MIN = 1024;
const CONTEXT_MAX = 2_000_000;
const CUSTOM_MODELS_MAX = 50;

type ModelDraft = {
  key: number;
  id: string;
  label: string;
  contextWindow: string;
  inputPrice: string;
  outputPrice: string;
  vision: boolean;
  reasoning: boolean;
  utility: boolean;
};

const emptyModelDraft = (key: number): ModelDraft => ({
  key,
  id: "",
  label: "",
  contextWindow: "",
  inputPrice: "",
  outputPrice: "",
  vision: false,
  reasoning: false,
  utility: false,
});

const draftsFromSpecs = (specs: CustomModelSpec[] | undefined): ModelDraft[] => {
  if (!specs || specs.length === 0) return [emptyModelDraft(1)];
  return specs.map((spec, index) => ({
    key: index + 1,
    id: spec.id,
    label: spec.label ?? "",
    contextWindow: spec.contextWindow !== undefined ? String(spec.contextWindow) : "",
    inputPrice: spec.inputPricePerMillion !== undefined ? String(spec.inputPricePerMillion) : "",
    outputPrice: spec.outputPricePerMillion !== undefined ? String(spec.outputPricePerMillion) : "",
    vision: Boolean(spec.vision),
    reasoning: Boolean(spec.reasoning),
    utility: Boolean(spec.utility),
  }));
};

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > BASE_URL_MAX) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

type ParseModelsResult = { ok: true; models: CustomModelSpec[] } | { ok: false; error: string };

function parseCustomModelDrafts(
  rows: ModelDraft[],
  t: ReturnType<typeof useMessages<"agents">>,
): ParseModelsResult {
  if (rows.length === 0) return { ok: false, error: t("providers.customModels.needOne") };
  const seen = new Set<string>();
  const models: CustomModelSpec[] = [];
  for (const row of rows) {
    const id = row.id.trim();
    if (id === "") return { ok: false, error: t("providers.customModels.needOne") };
    if (seen.has(id)) return { ok: false, error: t("providers.customModels.duplicate", { id }) };
    seen.add(id);

    let contextWindow: number | undefined;
    const rawContext = row.contextWindow.trim();
    if (rawContext !== "") {
      if (!/^\d+$/.test(rawContext)) {
        return { ok: false, error: t("providers.customModels.contextInvalid") };
      }
      const parsed = Number(rawContext);
      if (!Number.isInteger(parsed) || parsed < CONTEXT_MIN || parsed > CONTEXT_MAX) {
        return { ok: false, error: t("providers.customModels.contextInvalid") };
      }
      contextWindow = parsed;
    }

    let inputPricePerMillion: number | undefined;
    const rawInput = row.inputPrice.trim();
    if (rawInput !== "") {
      const parsed = Number(rawInput);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false, error: t("providers.customModels.priceInvalid") };
      }
      inputPricePerMillion = parsed;
    }

    let outputPricePerMillion: number | undefined;
    const rawOutput = row.outputPrice.trim();
    if (rawOutput !== "") {
      const parsed = Number(rawOutput);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false, error: t("providers.customModels.priceInvalid") };
      }
      outputPricePerMillion = parsed;
    }

    const label = row.label.trim();
    models.push({
      id,
      ...(label !== "" && { label }),
      ...(contextWindow !== undefined && { contextWindow }),
      ...(inputPricePerMillion !== undefined && { inputPricePerMillion }),
      ...(outputPricePerMillion !== undefined && { outputPricePerMillion }),
      ...(row.vision && { vision: true }),
      ...(row.reasoning && { reasoning: true }),
      ...(row.utility && { utility: true }),
    });
  }
  return { ok: true, models };
}

/** The settings section: workspace AI providers, credentials and primary selection. */
export function ProvidersSection() {
  const t = useMessages("agents");
  const common = useMessages("common");
  const outcome = useOutcome();
  const { workspaceId } = useRouteParams("settings");
  const rights = useAgentRights(workspaceId);
  const canManage = can(rights.role, "manage_credentials");

  const credentials = useApiQuery("listCredentials", { workspaceId }, { enabled: canManage });
  const settings = useApiQuery("getSettings", { workspaceId }, { enabled: canManage });

  const [adding, setAdding] = useState(false);
  const [rotating, setRotating] = useState<Credential | null>(null);
  const [confirming, setConfirming] = useState<{ credential: Credential; purge: boolean } | null>(null);

  const refetchAll = () => [
    { method: "listCredentials" as const, args: { workspaceId } },
    { method: "getSettings" as const, args: { workspaceId } },
    { method: "listModels" as const },
    { method: "getAgentRuntime" as const, args: { workspaceId } },
    { method: "getAgent" as const, args: { workspaceId } },
    { method: "getPrincipalAgent" as const, args: { workspaceId } },
  ];

  const setPrimary = useApiMutation("updateSettings", {
    invalidates: refetchAll,
    onError: outcome.failed,
  });

  const remove = useApiMutation("deleteCredential", {
    invalidates: refetchAll,
    onError: outcome.failed,
  });

  if (!canManage) return null;

  if (credentials.isPending || settings.isPending) return <PartLoading />;
  if (credentials.isError) {
    return (
      <PartError
        title={t("providers.failed")}
        error={credentials.error}
        onRetry={() => void credentials.refetch()}
      />
    );
  }
  if (settings.isError) {
    return (
      <PartError
        title={t("providers.failed")}
        error={settings.error}
        onRetry={() => void settings.refetch()}
      />
    );
  }

  const primaryId = settings.data.primaryCredentialId;
  const active = credentials.data.filter((cred) => cred.revokedAt === null);
  const revoked = credentials.data.filter((cred) => cred.revokedAt !== null);

  const addButton = (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setAdding(true)}>
      {t("providers.add")}
    </Button>
  );

  const handlePrimary = (cred: Credential, makePrimary: boolean) => {
    setPrimary.mutate(
      { workspaceId, body: { primaryCredentialId: makePrimary ? cred.id : null } },
      {
        onSuccess: () =>
          outcome.done(
            makePrimary ? t("providers.primarySaved", { label: cred.label }) : t("providers.primaryCleared"),
          ),
      },
    );
  };

  const handleDelete = () => {
    if (confirming === null) return;
    const { credential, purge } = confirming;
    remove.mutate(
      { workspaceId, credentialId: credential.id, query: { purge } },
      {
        onSettled: () => setConfirming(null),
        onSuccess: () =>
          outcome.done(
            t(purge ? "providers.purgedDone" : "providers.revokedDone", { label: credential.label }),
          ),
      },
    );
  };

  return (
    <div className="providers-section">
      {credentials.data.length === 0 ? (
        <EmptyState title={t("providers.empty")} description={t("providers.emptyBody")} action={addButton} />
      ) : (
        <>
          <div className="agents-head providers-bar">
            <p className="providers-lead">{t("providers.lead")}</p>
            {addButton}
          </div>
          {active.length > 0 && (
            <Group label={t("providers.active")} list={false} className="providers-group">
              <ul className="agent-history" aria-label={t("providers.active")}>
                {active.map((cred) => {
                  const isPrimary = primaryId === cred.id;
                  return (
                    <CredentialItem
                      key={cred.id}
                      credential={cred}
                      isPrimary={isPrimary}
                      busyPrimary={setPrimary.isPending}
                      onSetPrimary={() => handlePrimary(cred, !isPrimary)}
                      onRotate={() => setRotating(cred)}
                      onRevoke={() => setConfirming({ credential: cred, purge: false })}
                      onPurge={() => setConfirming({ credential: cred, purge: true })}
                    />
                  );
                })}
              </ul>
            </Group>
          )}
          {revoked.length > 0 && (
            <Group label={t("providers.revoked")} list={false} className="providers-group">
              <ul className="agent-history" aria-label={t("providers.revoked")}>
                {revoked.map((cred) => (
                  <CredentialItem
                    key={cred.id}
                    credential={cred}
                    isPrimary={false}
                    busyPrimary={false}
                    onRotate={() => setRotating(cred)}
                    onPurge={() => setConfirming({ credential: cred, purge: true })}
                  />
                ))}
              </ul>
            </Group>
          )}
        </>
      )}

      {adding && (
        <AddProviderDialog
          workspaceId={workspaceId}
          refetchAll={refetchAll}
          onClose={() => setAdding(false)}
        />
      )}

      {rotating !== null && (
        <RotateCredentialDialog
          workspaceId={workspaceId}
          credential={rotating}
          refetchAll={refetchAll}
          onClose={() => setRotating(null)}
        />
      )}

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={
          confirming === null
            ? ""
            : t(confirming.purge ? "providers.purgeTitle" : "providers.revokeTitle", {
                label: confirming.credential.label,
              })
        }
        description={
          confirming === null ? "" : t(confirming.purge ? "providers.purgeBody" : "providers.revokeBody")
        }
        confirmLabel={
          confirming === null
            ? ""
            : t(confirming.purge ? "providers.purgeConfirm" : "providers.revokeConfirm")
        }
        cancelLabel={common("action.cancel")}
        tone={confirming?.purge ? "danger" : "default"}
        confirming={remove.isPending}
        onConfirm={handleDelete}
      />
    </div>
  );
}

function CredentialItem({
  credential,
  isPrimary,
  busyPrimary,
  onSetPrimary,
  onRotate,
  onRevoke,
  onPurge,
}: {
  credential: Credential;
  isPrimary: boolean;
  busyPrimary: boolean;
  onSetPrimary?: () => void;
  onRotate: () => void;
  onRevoke?: () => void;
  onPurge: () => void;
}) {
  const t = useMessages("agents");
  const isRevoked = credential.revokedAt !== null;
  const isCustom = credential.provider === "custom";
  const hasNoKey = isCustom && (credential.keyPreview === "none" || credential.keyPreview === "");
  const modelCount = credential.customModels?.length ?? 0;

  return (
    <li className="provider-item">
      <div className="provider-item__head">
        <span className="provider-item__label">{credential.label}</span>
        <span className="agent-meta">{t(`provider.name.${credential.provider}`)}</span>
        {isPrimary && <Chip>{t("providers.primary")}</Chip>}
        {isRevoked && <Chip>{t("providers.revokedBadge")}</Chip>}
      </div>
      <div className="provider-item__meta">
        {hasNoKey ? (
          <span>{t("providers.noKey")}</span>
        ) : (
          <code className="provider-item__code">{credential.keyPreview}</code>
        )}
        {isCustom && credential.baseUrl && <code className="provider-item__code">{credential.baseUrl}</code>}
        {isCustom && <span>{t("providers.modelCount", { count: modelCount })}</span>}
      </div>
      <div className="provider-item__actions">
        {!isRevoked && onSetPrimary !== undefined && (
          <Button size="sm" variant="quiet" disabled={busyPrimary} onClick={onSetPrimary}>
            {t(isPrimary ? "providers.clearPrimary" : "providers.setPrimary")}
          </Button>
        )}
        <Button size="sm" variant="quiet" onClick={onRotate}>
          {t(isRevoked ? "providers.reactivate" : isCustom ? "providers.edit" : "providers.rotate")}
        </Button>
        {!isRevoked && onRevoke !== undefined && (
          <Button size="sm" variant="quiet" onClick={onRevoke}>
            {t("providers.revoke")}
          </Button>
        )}
        <Button size="sm" variant="quiet" className="provider-item__danger" onClick={onPurge}>
          {t("providers.purge")}
        </Button>
      </div>
    </li>
  );
}

function CustomModelsEditor({
  rows,
  disabled,
  error,
  onChange,
  onTouch,
}: {
  rows: ModelDraft[];
  disabled: boolean;
  error?: string;
  onChange: (next: ModelDraft[]) => void;
  onTouch?: () => void;
}) {
  const t = useMessages("agents");
  const updateRow = (key: number, patch: Partial<ModelDraft>) => {
    onTouch?.();
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };
  const addRow = () => {
    if (rows.length >= CUSTOM_MODELS_MAX) return;
    onTouch?.();
    const nextKey = Math.max(0, ...rows.map((row) => row.key)) + 1;
    onChange([...rows, emptyModelDraft(nextKey)]);
  };
  const removeRow = (key: number) => {
    if (rows.length <= 1) return;
    onTouch?.();
    onChange(rows.filter((row) => row.key !== key));
  };

  return (
    <fieldset className="agent-fieldset provider-models" onBlur={() => onTouch?.()}>
      <legend className="agent-fieldset__legend">{t("providers.customModels.title")}</legend>
      <p className="agent-section__help">{t("providers.customModels.hint")}</p>
      <ul className="provider-models__list">
        {rows.map((row, index) => (
          <li key={row.key} className="provider-models__row">
            <div className="provider-models__grid">
              <Field label={t("providers.customModels.id")} required>
                <Input
                  mono
                  value={row.id}
                  maxLength={MODEL_ID_MAX}
                  placeholder={t("providers.customModels.idPlaceholder")}
                  disabled={disabled}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => updateRow(row.key, { id: event.target.value })}
                />
              </Field>
              <Field label={t("providers.customModels.label")}>
                <Input
                  value={row.label}
                  maxLength={MODEL_LABEL_MAX}
                  placeholder={t("providers.customModels.labelPlaceholder")}
                  disabled={disabled}
                  onChange={(event) => updateRow(row.key, { label: event.target.value })}
                />
              </Field>
              <Field label={t("providers.customModels.contextWindow")}>
                <Input
                  inputMode="numeric"
                  value={row.contextWindow}
                  placeholder={t("providers.customModels.contextPlaceholder")}
                  disabled={disabled}
                  onChange={(event) => updateRow(row.key, { contextWindow: event.target.value })}
                />
              </Field>
              <Field label={t("providers.customModels.inputPrice")}>
                <Input
                  inputMode="decimal"
                  value={row.inputPrice}
                  placeholder="0"
                  disabled={disabled}
                  onChange={(event) => updateRow(row.key, { inputPrice: event.target.value })}
                />
              </Field>
              <Field label={t("providers.customModels.outputPrice")}>
                <Input
                  inputMode="decimal"
                  value={row.outputPrice}
                  placeholder="0"
                  disabled={disabled}
                  onChange={(event) => updateRow(row.key, { outputPrice: event.target.value })}
                />
              </Field>
              <Checkbox
                label={t("providers.customModels.vision")}
                checked={row.vision}
                disabled={disabled}
                onCheckedChange={(checked) => updateRow(row.key, { vision: checked === true })}
              />
              <Checkbox
                label={t("providers.customModels.reasoning")}
                checked={row.reasoning}
                disabled={disabled}
                onCheckedChange={(checked) => updateRow(row.key, { reasoning: checked === true })}
              />
              <Checkbox
                label={t("providers.customModels.utility")}
                checked={row.utility}
                disabled={disabled}
                onCheckedChange={(checked) => updateRow(row.key, { utility: checked === true })}
              />
            </div>
            {rows.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                icon={<Trash2 size={14} />}
                aria-label={t("providers.customModels.remove", { index: index + 1 })}
                onClick={() => removeRow(row.key)}
              />
            )}
          </li>
        ))}
      </ul>
      {error !== undefined && <p className="agent-error">{error}</p>}
      <div>
        <Button
          type="button"
          variant="quiet"
          size="sm"
          disabled={disabled || rows.length >= CUSTOM_MODELS_MAX}
          icon={<Plus size={14} />}
          onClick={addRow}
        >
          {t("providers.customModels.add")}
        </Button>
      </div>
    </fieldset>
  );
}

type InvalidationList = () => Array<
  | { method: "listCredentials"; args: { workspaceId: string } }
  | { method: "getSettings"; args: { workspaceId: string } }
  | { method: "listModels" }
  | { method: "getAgentRuntime"; args: { workspaceId: string } }
  | { method: "getAgent"; args: { workspaceId: string } }
  | { method: "getPrincipalAgent"; args: { workspaceId: string } }
>;

function AddProviderDialog({
  workspaceId,
  refetchAll,
  onClose,
}: {
  workspaceId: string;
  refetchAll: InvalidationList;
  onClose: () => void;
}) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const describe = useErrorMessage("agents");
  const outcome = useOutcome();

  const [provider, setProvider] = useState<CredentialProvider>("anthropic");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [models, setModels] = useState<ModelDraft[]>(() => [emptyModelDraft(1)]);
  const [touched, setTouched] = useState(false);
  const [modelsTouched, setModelsTouched] = useState(false);

  const create = useApiMutation("createCredential", {
    gcTime: 0,
    invalidates: refetchAll,
    onSuccess: (created) => {
      outcome.done(t("providers.added", { label: created.label }));
      onClose();
    },
  });

  const isCustom = provider === "custom";
  const trimmedLabel = label.trim();
  const trimmedKey = apiKey.trim();
  const keyTooShort = !isCustom && trimmedKey.length > 0 && trimmedKey.length < API_KEY_MIN;
  const baseUrlInvalid = isCustom && (touched || baseUrl.trim() !== "") && !isValidHttpUrl(baseUrl);
  const parsedModels = isCustom ? parseCustomModelDrafts(models, t) : null;

  const ready =
    trimmedLabel !== "" &&
    !create.isPending &&
    (isCustom
      ? isValidHttpUrl(baseUrl) && parsedModels !== null && parsedModels.ok
      : trimmedKey.length >= API_KEY_MIN && trimmedKey.length <= API_KEY_MAX);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    setModelsTouched(true);
    if (!ready) return;
    if (isCustom && parsedModels?.ok) {
      create.mutate({
        workspaceId,
        body: {
          label: trimmedLabel,
          provider: "custom",
          baseUrl: baseUrl.trim(),
          customModels: parsedModels.models,
          ...(trimmedKey !== "" && { apiKey: trimmedKey }),
        },
      });
      return;
    }
    create.mutate({
      workspaceId,
      body: {
        label: trimmedLabel,
        provider,
        apiKey: trimmedKey,
      },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        title={t("providers.addTitle")}
        closeLabel={common("action.close")}
        size={isCustom ? "lg" : "md"}
        footer={
          <>
            <Button variant="quiet" onClick={onClose} disabled={create.isPending}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="add-provider-form"
              disabled={!ready}
              loading={create.isPending}
            >
              {t("providers.addSubmit")}
            </Button>
          </>
        }
      >
        <form id="add-provider-form" className="provider-form" onSubmit={submit}>
          <Field label={t("providers.field.provider")} required>
            <Select
              value={provider}
              disabled={create.isPending}
              onValueChange={(value) => {
                const matched = CREDENTIAL_PROVIDERS.find((each) => each === value);
                if (matched !== undefined) {
                  setProvider(matched);
                  setApiKey("");
                  create.reset();
                }
              }}
            >
              {CREDENTIAL_PROVIDERS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`provider.name.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Field label={t("providers.field.label")} required>
            <Input
              value={label}
              maxLength={LABEL_MAX}
              placeholder={t("providers.field.labelPlaceholder")}
              disabled={create.isPending}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>
          <Field
            label={t("providers.field.apiKey")}
            required={!isCustom}
            hint={t(isCustom ? "providers.field.apiKeyHintCustom" : "providers.field.apiKeyHintNative")}
            {...(keyTooShort && { error: t("providers.field.apiKeyShort") })}
          >
            <Input
              mono
              type="password"
              value={apiKey}
              maxLength={API_KEY_MAX}
              autoComplete="off"
              disabled={create.isPending}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </Field>
          {isCustom && (
            <>
              <Field
                label={t("providers.field.baseUrl")}
                required
                hint={t("providers.field.baseUrlHint")}
                {...(baseUrlInvalid && { error: t("providers.field.baseUrlInvalid") })}
              >
                <Input
                  mono
                  value={baseUrl}
                  maxLength={BASE_URL_MAX}
                  placeholder={t("providers.field.baseUrlPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={create.isPending}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  onBlur={() => setTouched(true)}
                />
              </Field>
              <CustomModelsEditor
                rows={models}
                disabled={create.isPending}
                {...(modelsTouched &&
                  parsedModels !== null &&
                  !parsedModels.ok && { error: parsedModels.error })}
                onChange={setModels}
                onTouch={() => setModelsTouched(true)}
              />
            </>
          )}
          {create.isError && <Callout tone="danger">{describe(create.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RotateCredentialDialog({
  workspaceId,
  credential,
  refetchAll,
  onClose,
}: {
  workspaceId: string;
  credential: Credential;
  refetchAll: InvalidationList;
  onClose: () => void;
}) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const describe = useErrorMessage("agents");
  const outcome = useOutcome();
  const isCustom = credential.provider === "custom";

  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(credential.baseUrl ?? "");
  const [models, setModels] = useState<ModelDraft[]>(() => draftsFromSpecs(credential.customModels));
  const [touched, setTouched] = useState(false);
  const [modelsTouched, setModelsTouched] = useState(false);

  const rotate = useApiMutation("rotateCredential", {
    gcTime: 0,
    invalidates: refetchAll,
    onSuccess: (updated) => {
      outcome.done(t("providers.rotated", { label: updated.label }));
      onClose();
    },
  });

  const trimmedKey = apiKey.trim();
  const keyTooShort = !isCustom && trimmedKey.length > 0 && trimmedKey.length < API_KEY_MIN;
  const baseUrlInvalid = isCustom && (touched || baseUrl.trim() !== "") && !isValidHttpUrl(baseUrl);
  const parsedModels = isCustom ? parseCustomModelDrafts(models, t) : null;

  const ready =
    !rotate.isPending &&
    (isCustom
      ? isValidHttpUrl(baseUrl) && parsedModels !== null && parsedModels.ok
      : trimmedKey.length >= API_KEY_MIN && trimmedKey.length <= API_KEY_MAX);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    setModelsTouched(true);
    if (!ready) return;
    if (isCustom && parsedModels?.ok) {
      rotate.mutate({
        workspaceId,
        credentialId: credential.id,
        body: {
          baseUrl: baseUrl.trim(),
          customModels: parsedModels.models,
          ...(trimmedKey !== "" && { apiKey: trimmedKey }),
        },
      });
      return;
    }
    rotate.mutate({
      workspaceId,
      credentialId: credential.id,
      body: { apiKey: trimmedKey },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        title={t(isCustom ? "providers.updateTitle" : "providers.rotateTitle", { label: credential.label })}
        closeLabel={common("action.close")}
        size={isCustom ? "lg" : "md"}
        footer={
          <>
            <Button variant="quiet" onClick={onClose} disabled={rotate.isPending}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="rotate-credential-form"
              disabled={!ready}
              loading={rotate.isPending}
            >
              {t("providers.rotateSubmit")}
            </Button>
          </>
        }
      >
        <form id="rotate-credential-form" className="provider-form" onSubmit={submit}>
          <Field
            label={t("providers.field.apiKey")}
            required={!isCustom}
            hint={t(isCustom ? "providers.field.apiKeyHintRotateCustom" : "providers.field.apiKeyHintNative")}
            {...(keyTooShort && { error: t("providers.field.apiKeyShort") })}
          >
            <Input
              mono
              type="password"
              value={apiKey}
              maxLength={API_KEY_MAX}
              autoComplete="off"
              disabled={rotate.isPending}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </Field>
          {isCustom && (
            <>
              <Field
                label={t("providers.field.baseUrl")}
                required
                hint={t("providers.field.baseUrlHint")}
                {...(baseUrlInvalid && { error: t("providers.field.baseUrlInvalid") })}
              >
                <Input
                  mono
                  value={baseUrl}
                  maxLength={BASE_URL_MAX}
                  placeholder={t("providers.field.baseUrlPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={rotate.isPending}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  onBlur={() => setTouched(true)}
                />
              </Field>
              <CustomModelsEditor
                rows={models}
                disabled={rotate.isPending}
                {...(modelsTouched &&
                  parsedModels !== null &&
                  !parsedModels.ok && { error: parsedModels.error })}
                onChange={setModels}
                onTouch={() => setModelsTouched(true)}
              />
            </>
          )}
          {rotate.isError && <Callout tone="danger">{describe(rotate.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
