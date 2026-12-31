import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  type AiAccountKind,
  type AiAccountSharing,
  type AiExecutionAccount,
  EXECUTION_PURPOSES,
  type ExecutionPurpose,
  HARNESS_EXECUTORS,
  type HarnessExecutor,
} from "@vanr/contract";
import { Button, Callout, Checkbox, Dialog, DialogContent, Field, Input, Select, SelectItem } from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  type AiAccountRunnerSummary,
  aiAccountsQueryKey,
  createAiAccount,
  grantAiAccount,
} from "./ai-accounts-client.ts";
import { useOutcome } from "./shared.tsx";

const ALL_SECTORS_VALUE = "__all_sectors__";

function parseOptionalNumber(raw: string, integerOnly: boolean): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (integerOnly && !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return integerOnly ? (Number.isSafeInteger(parsed) ? parsed : undefined) : parsed;
}

export function RegisterAiAccountDialog({
  workspaceId,
  canManageCredentials,
  runners,
  onClose,
}: {
  workspaceId: string;
  canManageCredentials: boolean;
  runners: readonly AiAccountRunnerSummary[];
  onClose: () => void;
}) {
  const t = useMessages("settings");
  const common = useMessages("common");
  const describe = useErrorMessage("settings");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();

  const credentials = useApiQuery("listCredentials", { workspaceId }, { enabled: canManageCredentials });
  const activeCredentials = (credentials.data ?? []).filter((cred) => cred.revokedAt === null);
  const activeRunners = runners.filter((runner) => runner.revokedAt === null);

  const [kind, setKind] = useState<AiAccountKind>(
    canManageCredentials && activeRunners.length === 0 ? "api_credential" : "runner_harness",
  );
  const [label, setLabel] = useState("");
  const [sharing, setSharing] = useState<AiAccountSharing>("personal");
  const [credentialId, setCredentialId] = useState("");
  const [runnerId, setRunnerId] = useState("");
  const resolvedCredentialId = credentialId || (activeCredentials[0]?.id ?? "");
  const resolvedRunnerId = runnerId || (activeRunners[0]?.id ?? "");
  const selectedRunner = activeRunners.find((runner) => runner.id === resolvedRunnerId);
  const availableExecutors: readonly HarnessExecutor[] =
    selectedRunner && selectedRunner.executors.length > 0 ? selectedRunner.executors : HARNESS_EXECUTORS;
  const [executor, setExecutor] = useState<HarnessExecutor>(availableExecutors[0] ?? "claude_code");
  const resolvedExecutor = availableExecutors.includes(executor)
    ? executor
    : (availableExecutors[0] ?? "claude_code");
  const [model, setModel] = useState("");
  const [maxConcurrency, setMaxConcurrency] = useState("");

  const parsedConcurrency = parseOptionalNumber(maxConcurrency, true);
  const create = useMutation({
    mutationFn: () =>
      createAiAccount(client, workspaceId, {
        label: label.trim(),
        kind,
        sharing,
        ...(kind === "api_credential"
          ? { credentialId: resolvedCredentialId }
          : { runnerId: resolvedRunnerId, executor: resolvedExecutor }),
        ...(model.trim() !== "" && { model: model.trim() }),
        ...(parsedConcurrency !== null &&
          parsedConcurrency !== undefined && {
            maxConcurrency: parsedConcurrency,
          }),
      }),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: aiAccountsQueryKey(workspaceId) });
      outcome.done(t("aiAccounts.dialog.registeredDone", { label: created.label }));
      onClose();
    },
  });

  const bindingReady = kind === "api_credential" ? resolvedCredentialId !== "" : resolvedRunnerId !== "";
  const ready = !create.isPending && label.trim() !== "" && bindingReady && parsedConcurrency !== undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) create.mutate();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("aiAccounts.dialog.registerTitle")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose} disabled={create.isPending}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="register-ai-account-form"
              disabled={!ready}
              loading={create.isPending}
            >
              {t("aiAccounts.dialog.registerSubmit")}
            </Button>
          </>
        }
      >
        <form id="register-ai-account-form" className="provider-form" onSubmit={submit}>
          <Field label={t("aiAccounts.field.label")} required>
            <Input
              value={label}
              maxLength={120}
              placeholder={t("aiAccounts.field.labelPlaceholder")}
              disabled={create.isPending}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>

          {canManageCredentials && (
            <Field label={t("aiAccounts.field.kind")}>
              <Select
                value={kind}
                disabled={create.isPending}
                onValueChange={(next) => {
                  if (next === "api_credential" || next === "runner_harness") setKind(next);
                }}
              >
                <SelectItem value="runner_harness">{t("aiAccounts.kind.runner_harness")}</SelectItem>
                <SelectItem value="api_credential">{t("aiAccounts.kind.api_credential")}</SelectItem>
              </Select>
            </Field>
          )}

          <Field label={t("aiAccounts.field.sharing")}>
            <Select
              value={sharing}
              disabled={create.isPending}
              onValueChange={(next) => {
                if (next === "personal" || next === "workspace") setSharing(next);
              }}
            >
              <SelectItem value="personal">{t("aiAccounts.scope.personal")}</SelectItem>
              <SelectItem value="workspace">{t("aiAccounts.scope.workspace")}</SelectItem>
            </Select>
          </Field>

          {kind === "api_credential" ? (
            <Field label={t("aiAccounts.field.credential")} required>
              {activeCredentials.length === 0 ? (
                <p className="agent-section__help">{t("aiAccounts.field.noCredentials")}</p>
              ) : (
                <Select
                  value={resolvedCredentialId}
                  placeholder={t("aiAccounts.field.credentialPlaceholder")}
                  disabled={create.isPending}
                  onValueChange={setCredentialId}
                >
                  {activeCredentials.map((cred) => (
                    <SelectItem key={cred.id} value={cred.id}>
                      {cred.label}
                    </SelectItem>
                  ))}
                </Select>
              )}
            </Field>
          ) : (
            <>
              <Field label={t("aiAccounts.field.runner")} required>
                {activeRunners.length === 0 ? (
                  <p className="agent-section__help">{t("aiAccounts.field.noRunners")}</p>
                ) : (
                  <Select
                    value={resolvedRunnerId}
                    placeholder={t("aiAccounts.field.runnerPlaceholder")}
                    disabled={create.isPending}
                    onValueChange={setRunnerId}
                  >
                    {activeRunners.map((runner) => (
                      <SelectItem key={runner.id} value={runner.id}>
                        {runner.name}
                      </SelectItem>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label={t("aiAccounts.field.executor")} required>
                <Select
                  value={resolvedExecutor}
                  disabled={create.isPending}
                  onValueChange={(next) => {
                    const matched = HARNESS_EXECUTORS.find((item) => item === next);
                    if (matched) setExecutor(matched);
                  }}
                >
                  {availableExecutors.map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            </>
          )}

          <Field label={t("aiAccounts.field.model")}>
            <Input
              value={model}
              maxLength={160}
              disabled={create.isPending}
              onChange={(event) => setModel(event.target.value)}
            />
          </Field>
          <Field label={t("aiAccounts.field.maxConcurrency")}>
            <Input
              inputMode="numeric"
              value={maxConcurrency}
              disabled={create.isPending}
              onChange={(event) => setMaxConcurrency(event.target.value)}
            />
          </Field>
          {create.isError && <Callout tone="danger">{describe(create.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function GrantAiAccountDialog({
  workspaceId,
  account,
  onClose,
}: {
  workspaceId: string;
  account: AiExecutionAccount;
  onClose: () => void;
}) {
  const t = useMessages("settings");
  const common = useMessages("common");
  const describe = useErrorMessage("settings");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();

  const sectors = useApiQuery("listSectors", { workspaceId });
  const activeSectors = (sectors.data ?? []).filter((sector) => sector.archivedAt === null);

  const [purposes, setPurposes] = useState<ExecutionPurpose[]>(["sector"]);
  const [sectorId, setSectorId] = useState(ALL_SECTORS_VALUE);
  const [maxConcurrency, setMaxConcurrency] = useState("");
  const [maxDailyRuns, setMaxDailyRuns] = useState("");
  const [maxMonthlyUsd, setMaxMonthlyUsd] = useState("");

  const parsedConcurrency = parseOptionalNumber(maxConcurrency, true);
  const parsedDailyRuns = parseOptionalNumber(maxDailyRuns, true);
  const parsedMonthlyUsd = parseOptionalNumber(maxMonthlyUsd, false);

  const grant = useMutation({
    mutationFn: () =>
      grantAiAccount(client, workspaceId, account.id, {
        purposes,
        sectorId: sectorId === ALL_SECTORS_VALUE ? null : sectorId,
        maxConcurrency: parsedConcurrency ?? null,
        maxDailyRuns: parsedDailyRuns ?? null,
        maxMonthlyUsd: parsedMonthlyUsd ?? null,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: aiAccountsQueryKey(workspaceId) });
      outcome.done(t("aiAccounts.grantDone", { label: account.label }));
      onClose();
    },
  });

  const togglePurpose = (purpose: ExecutionPurpose, checked: boolean) => {
    setPurposes((current) =>
      checked
        ? current.includes(purpose)
          ? current
          : [...current, purpose]
        : current.filter((item) => item !== purpose),
    );
  };

  const ready =
    !grant.isPending &&
    purposes.length > 0 &&
    parsedConcurrency !== undefined &&
    parsedDailyRuns !== undefined &&
    parsedMonthlyUsd !== undefined;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={t("aiAccounts.grantTitle", { label: account.label })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose} disabled={grant.isPending}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="grant-ai-account-form"
              disabled={!ready}
              loading={grant.isPending}
            >
              {t("aiAccounts.grantSubmit")}
            </Button>
          </>
        }
      >
        <form
          id="grant-ai-account-form"
          className="provider-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) grant.mutate();
          }}
        >
          <fieldset className="agent-fieldset">
            <legend className="ai-accounts__legend">{t("aiAccounts.field.purposes")}</legend>
            <div className="ai-accounts__purposes">
              {EXECUTION_PURPOSES.map((purpose) => (
                <Checkbox
                  key={purpose}
                  label={t(`aiAccounts.purpose.${purpose}`)}
                  checked={purposes.includes(purpose)}
                  disabled={grant.isPending}
                  onCheckedChange={(checked) => togglePurpose(purpose, Boolean(checked))}
                />
              ))}
            </div>
            {purposes.length === 0 && <p className="agent-error">{t("aiAccounts.field.purposesRequired")}</p>}
          </fieldset>

          <Field label={t("aiAccounts.field.sector")}>
            <Select value={sectorId} disabled={grant.isPending} onValueChange={setSectorId}>
              <SelectItem value={ALL_SECTORS_VALUE}>{t("aiAccounts.grantAllSectors")}</SelectItem>
              {activeSectors.map((sector) => (
                <SelectItem key={sector.id} value={sector.id}>
                  {sector.name}
                </SelectItem>
              ))}
            </Select>
          </Field>

          <div className="ai-accounts__limits">
            <Field label={t("aiAccounts.field.maxConcurrency")}>
              <Input
                inputMode="numeric"
                value={maxConcurrency}
                disabled={grant.isPending}
                onChange={(event) => setMaxConcurrency(event.target.value)}
              />
            </Field>
            <Field label={t("aiAccounts.field.maxDailyRuns")}>
              <Input
                inputMode="numeric"
                value={maxDailyRuns}
                disabled={grant.isPending}
                onChange={(event) => setMaxDailyRuns(event.target.value)}
              />
            </Field>
            <Field label={t("aiAccounts.field.maxMonthlyUsd")}>
              <Input
                inputMode="decimal"
                value={maxMonthlyUsd}
                disabled={grant.isPending}
                onChange={(event) => setMaxMonthlyUsd(event.target.value)}
              />
            </Field>
          </div>
          {grant.isError && <Callout tone="danger">{describe(grant.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
