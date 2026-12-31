import { type AiAccountRunnerSummary, type AiAccountWithGrants, isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import { type AiExecutionAccount, type AiExecutionGrant, can } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, EmptyState, Group } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { GrantAiAccountDialog, isRunnerBindable, RegisterAiAccountDialog } from "./AiAccountsDialogs.tsx";
import { PartError, PartLoading, useAgentRights, useOutcome } from "./shared.tsx";

type ConfirmAction =
  | { kind: "offer"; account: AiExecutionAccount; outstandingGrants: AiExecutionGrant[] }
  | { kind: "revokeConsent"; account: AiExecutionAccount }
  | { kind: "revokeGrant"; account: AiExecutionAccount; grant: AiExecutionGrant };

export function AiAccountsSection() {
  const t = useMessages("settings");
  const common = useMessages("common");
  const outcome = useOutcome();
  const { workspaceId } = useRouteParams("settings");
  const rights = useAgentRights(workspaceId);
  const canManageCredentials = can(rights.role, "manage_credentials");
  const currentUserId = rights.userId;

  const accountsQuery = useApiQuery("listAiAccounts", { workspaceId }, { retry: false });
  const sectorsQuery = useApiQuery("listSectors", { workspaceId });

  const [registering, setRegistering] = useState(false);
  const [grantingAccount, setGrantingAccount] = useState<AiExecutionAccount | null>(null);
  const [confirming, setConfirming] = useState<ConfirmAction | null>(null);

  const invalidates = () => [{ method: "listAiAccounts" as const, args: { workspaceId } }];
  const offerMutation = useApiMutation("consentAiAccount", {
    invalidates,
    onSuccess: (updated) => {
      setConfirming(null);
      outcome.done(t("aiAccounts.offeredDone", { label: updated.label }));
    },
    onError: (error) => {
      setConfirming(null);
      outcome.failed(error);
    },
  });
  const revokeConsentMutation = useApiMutation("revokeAiAccountConsent", {
    invalidates,
    onSuccess: (updated) => {
      setConfirming(null);
      outcome.done(t("aiAccounts.consentRevokedDone", { label: updated.label }));
    },
    onError: (error) => {
      setConfirming(null);
      outcome.failed(error);
    },
  });
  const revokeGrantMutation = useApiMutation("revokeAiAccountGrant", {
    invalidates,
    onSuccess: () => {
      setConfirming(null);
      outcome.done(t("aiAccounts.grantRevokedDone"));
    },
    onError: (error) => {
      setConfirming(null);
      outcome.failed(error);
    },
  });
  const confirmBusy =
    offerMutation.isPending || revokeConsentMutation.isPending || revokeGrantMutation.isPending;

  if (accountsQuery.isPending) return <PartLoading />;
  if (accountsQuery.isError) {
    if (isApiError(accountsQuery.error) && accountsQuery.error.code === "route_not_found") return null;
    return (
      <PartError
        title={t("aiAccounts.failed")}
        error={accountsQuery.error}
        onRetry={() => void accountsQuery.refetch()}
      />
    );
  }

  const { accounts, runners, policy } = accountsQuery.data;
  const sectorNames = new Map((sectorsQuery.data ?? []).map((sector) => [sector.id, sector.name]));
  const personalAccounts = accounts.filter((entry) => entry.account.sharing === "personal");
  const workspaceAccounts = accounts.filter((entry) => entry.account.sharing === "workspace");
  const canRegister =
    canManageCredentials || runners.some((runner) => isRunnerBindable(runner, currentUserId, rights.manage));

  const registerButton = canRegister ? (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setRegistering(true)}>
      {t("aiAccounts.register")}
    </Button>
  ) : undefined;

  const formatGrantScope = (grant: AiExecutionGrant) => {
    const purposes = grant.purposes.map((purpose) => t(`aiAccounts.purpose.${purpose}`)).join(", ");
    const sector =
      grant.sectorId === null
        ? t("aiAccounts.grantAllSectors")
        : t("aiAccounts.grantSector", { name: sectorNames.get(grant.sectorId) ?? grant.sectorId });
    return `${purposes} (${sector})`;
  };

  const confirmText =
    confirming === null
      ? { title: "", description: "", label: "" }
      : confirming.kind === "offer"
        ? confirming.outstandingGrants.length > 0
          ? {
              title: t("aiAccounts.reofferTitle", { label: confirming.account.label }),
              description: t("aiAccounts.reofferBody", {
                count: confirming.outstandingGrants.length,
                scopes: confirming.outstandingGrants.map(formatGrantScope).join("; "),
              }),
              label: t("aiAccounts.offerConfirm"),
            }
          : {
              title: t("aiAccounts.offerTitle", { label: confirming.account.label }),
              description: t("aiAccounts.offerBody"),
              label: t("aiAccounts.offerConfirm"),
            }
        : confirming.kind === "revokeConsent"
          ? {
              title: t("aiAccounts.revokeConsentTitle", { label: confirming.account.label }),
              description: t("aiAccounts.revokeConsentBody"),
              label: t("aiAccounts.revokeConsentConfirm"),
            }
          : {
              title: t("aiAccounts.revokeGrantTitle"),
              description: t("aiAccounts.revokeGrantBody", {
                label: `${confirming.account.label} (${formatGrantScope(confirming.grant)})`,
              }),
              label: t("aiAccounts.revokeGrantConfirm"),
            };

  const sharedRowProps = {
    currentUserId,
    canManageCredentials,
    sectorNames,
    onOffer: (account: AiExecutionAccount, outstandingGrants: AiExecutionGrant[]) =>
      setConfirming({ kind: "offer", account, outstandingGrants }),
    onRevokeConsent: (account: AiExecutionAccount) => setConfirming({ kind: "revokeConsent", account }),
    onGrant: setGrantingAccount,
    onRevokeGrant: (account: AiExecutionAccount, grant: AiExecutionGrant) =>
      setConfirming({ kind: "revokeGrant", account, grant }),
  };

  return (
    <section className="ai-accounts" aria-labelledby="ai-accounts-heading">
      <div className="agents-head ai-accounts__head">
        <div className="ai-accounts__intro">
          <h2 id="ai-accounts-heading" className="ai-accounts__title">
            {t("aiAccounts.title")}
          </h2>
          <p className="ai-accounts__lead">{t("aiAccounts.lead")}</p>
        </div>
        {registerButton}
      </div>

      {!policy.allowPaidFallbackByDefault && (
        <Callout tone="info">{t("aiAccounts.paidFallbackNotice")}</Callout>
      )}

      {accounts.length === 0 ? (
        <EmptyState
          title={t("aiAccounts.emptyTitle")}
          description={t("aiAccounts.emptyBody")}
          {...(registerButton !== undefined && { action: registerButton })}
        />
      ) : (
        <>
          <AccountGroup
            label={t("aiAccounts.personalGroup")}
            help={t("aiAccounts.personalHelp")}
            empty={t("aiAccounts.personalEmpty")}
            entries={personalAccounts}
            rowProps={sharedRowProps}
          />
          <AccountGroup
            label={t("aiAccounts.workspaceGroup")}
            help={t("aiAccounts.workspaceHelp")}
            empty={t("aiAccounts.workspaceEmpty")}
            entries={workspaceAccounts}
            rowProps={sharedRowProps}
          />
        </>
      )}

      <Group label={t("aiAccounts.fleetGroup")} list={false} className="providers-group">
        {runners.length === 0 ? (
          <p className="ai-accounts__empty-line">{t("aiAccounts.fleetEmpty")}</p>
        ) : (
          <ul className="agent-history" aria-label={t("aiAccounts.fleetGroup")}>
            {runners.map((runner) => (
              <RunnerFleetRow key={runner.id} runner={runner} />
            ))}
          </ul>
        )}
      </Group>

      {registering && (
        <RegisterAiAccountDialog
          workspaceId={workspaceId}
          canManageCredentials={canManageCredentials}
          canManageAgents={rights.manage}
          currentUserId={currentUserId}
          runners={runners}
          onClose={() => setRegistering(false)}
        />
      )}

      {grantingAccount !== null && (
        <GrantAiAccountDialog
          workspaceId={workspaceId}
          account={grantingAccount}
          onClose={() => setGrantingAccount(null)}
        />
      )}

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={confirmText.title}
        description={confirmText.description}
        confirmLabel={confirmText.label}
        cancelLabel={common("action.cancel")}
        tone={confirming?.kind === "offer" ? "default" : "danger"}
        confirming={confirmBusy}
        onConfirm={() => {
          if (confirming === null) return;
          if (confirming.kind === "offer") {
            offerMutation.mutate({ workspaceId, accountId: confirming.account.id });
          } else if (confirming.kind === "revokeConsent") {
            revokeConsentMutation.mutate({ workspaceId, accountId: confirming.account.id });
          } else {
            revokeGrantMutation.mutate({
              workspaceId,
              accountId: confirming.account.id,
              grantId: confirming.grant.id,
            });
          }
        }}
      />
    </section>
  );
}

interface AccountRowSharedProps {
  currentUserId: string | undefined;
  canManageCredentials: boolean;
  sectorNames: ReadonlyMap<string, string>;
  onOffer: (account: AiExecutionAccount, outstandingGrants: AiExecutionGrant[]) => void;
  onRevokeConsent: (account: AiExecutionAccount) => void;
  onGrant: (account: AiExecutionAccount) => void;
  onRevokeGrant: (account: AiExecutionAccount, grant: AiExecutionGrant) => void;
}

function AccountGroup({
  label,
  help,
  empty,
  entries,
  rowProps,
}: {
  label: string;
  help: string;
  empty: string;
  entries: readonly AiAccountWithGrants[];
  rowProps: AccountRowSharedProps;
}) {
  return (
    <Group label={label} list={false} className="providers-group">
      <p className="ai-accounts__group-help">{help}</p>
      {entries.length === 0 ? (
        <p className="ai-accounts__empty-line">{empty}</p>
      ) : (
        <ul className="agent-history" aria-label={label}>
          {entries.map((entry) => (
            <AccountRow key={entry.account.id} entry={entry} {...rowProps} />
          ))}
        </ul>
      )}
    </Group>
  );
}

function AccountRow({
  entry,
  currentUserId,
  canManageCredentials,
  sectorNames,
  onOffer,
  onRevokeConsent,
  onGrant,
  onRevokeGrant,
}: AccountRowSharedProps & { entry: AiAccountWithGrants }) {
  const t = useMessages("settings");
  const { account, grants } = entry;
  const isOwner = currentUserId !== undefined && account.ownerUserId === currentUserId;
  const isConsented =
    account.sharing === "workspace" && account.ownerConsentAt !== null && account.ownerRevokedAt === null;
  const isConsentRevoked = account.ownerRevokedAt !== null;
  const activeGrants = grants.filter((grant) => grant.revokedAt === null);

  const key1State =
    account.sharing === "personal"
      ? t("aiAccounts.key1.private")
      : isConsentRevoked
        ? t("aiAccounts.key1.revoked")
        : isConsented
          ? t("aiAccounts.key1.consented")
          : t("aiAccounts.key1.pending");
  const key2State =
    account.sharing === "personal"
      ? t("aiAccounts.key2.notShared")
      : isConsentRevoked
        ? t("aiAccounts.key2.blockedRevoked")
        : activeGrants.length > 0
          ? t("aiAccounts.key2.activeCount", { count: activeGrants.length })
          : t("aiAccounts.key2.none");

  return (
    <li className="provider-item ai-account-item">
      <div className="provider-item__head">
        <span className="provider-item__label">{account.label}</span>
        <span className="agent-meta">{t(`aiAccounts.kind.${account.kind}`)}</span>
        <span className="agent-meta">{t(`aiAccounts.scope.${account.sharing}`)}</span>
        <span className="agent-meta">{t(isOwner ? "aiAccounts.ownerYou" : "aiAccounts.ownerOther")}</span>
      </div>

      <div className="provider-item__meta ai-accounts__numeric">
        <span>{t(`aiAccounts.status.${account.status}`)}</span>
        {account.executor !== null && (
          <span>{t("aiAccounts.executorLabel", { executor: account.executor })}</span>
        )}
        {account.model !== null && <span>{t("aiAccounts.modelLabel", { model: account.model })}</span>}
        {account.maxConcurrency !== null && (
          <span>{t("aiAccounts.maxConcurrency", { count: account.maxConcurrency })}</span>
        )}
      </div>

      <div className="ai-accounts__keys">
        <div
          className="ai-accounts__key"
          data-tone={isConsented ? "open" : isConsentRevoked ? "revoked" : "locked"}
        >
          <span className="ai-accounts__key-label">{t("aiAccounts.key1Label")}</span>
          <span className="ai-accounts__key-state">{key1State}</span>
          {isOwner && isConsented && (
            <div className="ai-accounts__key-action">
              <Button
                size="sm"
                variant="quiet"
                className="provider-item__danger"
                onClick={() => onRevokeConsent(account)}
              >
                {t("aiAccounts.revokeConsentAction")}
              </Button>
            </div>
          )}
          {isOwner && !isConsented && account.status === "active" && (
            <div className="ai-accounts__key-action">
              <Button size="sm" variant="quiet" onClick={() => onOffer(account, activeGrants)}>
                {t("aiAccounts.offerAction")}
              </Button>
            </div>
          )}
        </div>

        <div
          className="ai-accounts__key"
          data-tone={isConsented && activeGrants.length > 0 ? "open" : "locked"}
        >
          <span className="ai-accounts__key-label">{t("aiAccounts.key2Label")}</span>
          <span className="ai-accounts__key-state">{key2State}</span>
          {canManageCredentials && isConsented && account.status === "active" && (
            <div className="ai-accounts__key-action">
              <Button size="sm" variant="quiet" onClick={() => onGrant(account)}>
                {t("aiAccounts.grantAction")}
              </Button>
            </div>
          )}
        </div>
      </div>

      {grants.length > 0 && (
        <ul className="ai-accounts__grants">
          {grants.map((grant) => {
            const isRevoked = grant.revokedAt !== null;
            return (
              <li key={grant.id} className="ai-accounts__grant" data-revoked={isRevoked ? "true" : "false"}>
                <div className="ai-accounts__grant-info ai-accounts__numeric">
                  <span className="ai-accounts__grant-purposes">
                    {grant.purposes.map((purpose) => t(`aiAccounts.purpose.${purpose}`)).join(", ")}
                  </span>
                  <span>
                    {grant.sectorId === null
                      ? t("aiAccounts.grantAllSectors")
                      : t("aiAccounts.grantSector", {
                          name: sectorNames.get(grant.sectorId) ?? grant.sectorId,
                        })}
                  </span>
                  {grant.maxConcurrency !== null && (
                    <span>{t("aiAccounts.maxConcurrency", { count: grant.maxConcurrency })}</span>
                  )}
                  {grant.maxDailyRuns !== null && (
                    <span>{t("aiAccounts.grantDailyLimit", { count: grant.maxDailyRuns })}</span>
                  )}
                  {grant.maxMonthlyUsd !== null && (
                    <span>{t("aiAccounts.grantMonthlyLimit", { amount: grant.maxMonthlyUsd })}</span>
                  )}
                  {isRevoked && (
                    <span className="ai-accounts__revoked-text">{t("aiAccounts.grantRevokedTag")}</span>
                  )}
                </div>
                {canManageCredentials && !isRevoked && (
                  <Button
                    size="sm"
                    variant="quiet"
                    className="provider-item__danger"
                    onClick={() => onRevokeGrant(account, grant)}
                  >
                    {t("aiAccounts.revokeGrantAction")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

function RunnerFleetRow({ runner }: { runner: AiAccountRunnerSummary }) {
  const t = useMessages("settings");
  const stateKey =
    runner.revokedAt !== null
      ? "aiAccounts.runnerState.revoked"
      : runner.paused
        ? "aiAccounts.runnerState.paused"
        : runner.online
          ? "aiAccounts.runnerState.online"
          : "aiAccounts.runnerState.offline";
  return (
    <li className="provider-item ai-fleet-item">
      <div className="provider-item__head">
        <span className="provider-item__label">{runner.name}</span>
        <span className="agent-meta">{t(stateKey)}</span>
      </div>
      <div className="provider-item__meta ai-accounts__numeric">
        <span>{t(`aiAccounts.runnerScope.${runner.scope}`)}</span>
        <span>{t("aiAccounts.runnerCapacity", { count: runner.maxConcurrentHarnesses })}</span>
      </div>
    </li>
  );
}
