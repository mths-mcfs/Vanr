// The GitHub App: the GitHub accounts and organizations that installed it for this workspace, which
// repositories each one shares, and whether GitHub suspended it. Installing happens on GitHub, which
// sends the person back here; removing an installation stops the workspace's agent from reaching it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { GitHubAppInstallation } from "@vanr/contract";
import { Button, ConfirmDialog, Group, GroupActions, IdentityRow, Row } from "@vanr/ui";
import { GitBranch } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import {
  comeBackTo,
  isLost,
  leaveFor,
  MarkTile,
  type Part,
  PartError,
  useForgetOnLoss,
  useForgetReadOnLoss,
  useLatch,
  useReturnFocus,
} from "./shared.tsx";

const READS = ["getGithubApp", "listGithubRepositories"] as const;

export function useGitHubApp(workspaceId: string, offersId: string): Part {
  const t = useMessages("control");
  const common = useMessages("common");
  const outcome = useOutcome();
  const latch = useLatch();
  const focus = useReturnFocus(offersId);
  const forget = useForgetOnLoss(workspaceId, READS);
  const app = useApiQuery("getGithubApp", { workspaceId });
  const installed = (app.data?.installations.length ?? 0) > 0;
  const repositories = useApiQuery("listGithubRepositories", { workspaceId }, { enabled: installed });
  const [removing, setRemoving] = useState<GitHubAppInstallation | null>(null);
  const install = useApiMutation("installGithubApp");
  const remove = useApiMutation("deleteGithubAppInstallation", {
    invalidates: () => [
      { method: "getGithubApp" as const, args: { workspaceId } },
      { method: "listGithubRepositories" as const, args: { workspaceId } },
    ],
  });
  // Either read may be the one that says the workspace lost it, while the other fails for another reason.
  useForgetReadOnLoss(workspaceId, READS, isLost(app.error) ? app.error : repositories.error);
  // A suspended account lists nothing; an account missing from the answer is not known yet. Counts from
  // before a failed read are not shown as if they were current.
  const counts = repositories.isError ? undefined : repositories.data;
  const shared = (login: string) =>
    counts?.accounts.find((account) => account.login === login)?.repositories.length;

  const overlays = (
    <ConfirmDialog
      returnFocus={focus.back}
      open={removing !== null}
      onOpenChange={(next) => {
        if (!next && !remove.isPending) setRemoving(null);
      }}
      tone="danger"
      title={t("gh.removeTitle", { account: removing?.accountUsername ?? "" })}
      description={t("gh.removeBody")}
      confirmLabel={t("gh.remove")}
      cancelLabel={t("wire.keep")}
      confirming={remove.isPending}
      onConfirm={() => {
        const target = removing;
        if (target === null) return;
        latch(() =>
          remove.mutateAsync({ workspaceId, installationId: target.id }).then(
            (removed) => {
              setRemoving(null);
              const account = target.accountUsername;
              if (removed.uninstalledOnGitHub) outcome.done(t("gh.removed", { account }));
              else outcome.warn(t("gh.removedStillOnGitHub", { account }));
            },
            (error: unknown) => {
              setRemoving(null);
              forget(error);
              outcome.failed(error);
            },
          ),
        );
      }}
    />
  );

  if (app.isPending) return { kind: "github", pending: true, groups: null, offers: [], overlays };
  if (app.isError)
    return {
      kind: "github",
      pending: false,
      groups: <PartError title={t("gh.failed")} error={app.error} onRetry={() => void app.refetch()} />,
      offers: [],
      overlays,
    };

  const groups = (
    <>
      {app.data.installations.map((each) => {
        const count = shared(each.accountUsername);
        return (
          <Group key={each.id} role="group" aria-label={each.accountUsername}>
            <IdentityRow
              tile={<MarkTile icon={GitBranch} />}
              name={each.accountUsername}
              nameAs="h3"
              description={t("gh.gives")}
              value={t(each.suspended ? "gh.suspended" : "gh.installed")}
            />
            <Row
              kind="property"
              title={t("gh.repositories")}
              value={
                <>
                  {t(`gh.scope.${each.repoScope}`)}
                  {!each.suspended && count !== undefined && <small>{t("gh.repoCount", { count })}</small>}
                </>
              }
            />
            <GroupActions>
              <Button
                variant="quiet"
                aria-label={t("gh.removeNamed", { account: each.accountUsername })}
                onClick={() => {
                  focus.remember();
                  setRemoving(each);
                }}
              >
                {t("gh.remove")}
              </Button>
            </GroupActions>
          </Group>
        );
      })}
      {repositories.isError && installed && (
        <p className="conn-note" role="status">
          {t("gh.reposFailed")}{" "}
          <Button size="sm" variant="quiet" onClick={() => void repositories.refetch()}>
            {common("action.retry")}
          </Button>
        </p>
      )}
    </>
  );

  const offers = [
    <Row
      key="github-app"
      leading={<MarkTile icon={GitBranch} size="sm" />}
      title={t("gh.offerTitle")}
      detail={t(installed ? "gh.offerMore" : "gh.offerDetail")}
      value={app.data.installable ? undefined : t("gh.notSetUp")}
      trailing={
        app.data.installable ? (
          <Button
            size="sm"
            variant="quiet"
            aria-label={t("conn.connectNamed", { name: t("gh.offerTitle") })}
            loading={install.isPending}
            onClick={() =>
              latch(() =>
                install
                  .mutateAsync({ workspaceId, body: { nextPath: comeBackTo(workspaceId, "connectors") } })
                  .then(
                    (installUrl) => leaveFor(installUrl),
                    (error: unknown) => {
                      forget(error);
                      outcome.failed(error);
                    },
                  ),
              )
            }
          >
            {t("svc.connect")}
          </Button>
        ) : undefined
      }
    />,
  ];

  return { kind: "github", pending: false, groups, offers, overlays };
}
