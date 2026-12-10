// The proposals page: changes the agent suggests to its instructions and to what the workspace
// remembers, each one a group decided in place. The waiting ones come first, then the decided ones
// under a quiet label, the newest first in each. Creating one sends an event, deciding one does not,
// so the list is also read again every minute.
import { useApiQuery } from "@vanr/client/react";
import { EmptyState, GroupLabel, Screen } from "@vanr/ui";
import { useMemo } from "react";
import { useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useDirectory } from "../shared.tsx";
import { ProposalCard } from "./ProposalCard.tsx";

const REFRESH_MS = 60_000;

export function ProposalsScreen() {
  const t = useMessages("control");
  const shell = useMessages("shell");
  const { workspaceId } = useRouteParams("proposals");
  const directory = useDirectory(workspaceId);
  const proposals = useApiQuery("listProposals", { workspaceId }, { refetchInterval: REFRESH_MS });
  useDocumentTitle(shell("route.proposals"));

  const [waiting, decided] = useMemo(() => {
    const newest = [...(proposals.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return [
      newest.filter((proposal) => proposal.status === "pending"),
      newest.filter((proposal) => proposal.status !== "pending"),
    ];
  }, [proposals.data]);

  return (
    <Screen className="control">
      <h1 className="vr-visually-hidden">{shell("route.proposals")}</h1>
      {proposals.isPending ? (
        <ScreenLoading />
      ) : proposals.isError ? (
        <ScreenError
          title={t("proposals.failed")}
          error={proposals.error}
          onRetry={() => void proposals.refetch()}
          namespace="control"
        />
      ) : waiting.length === 0 && decided.length === 0 ? (
        <EmptyState title={t("empty.proposals.title")} description={t("empty.proposals.body")} />
      ) : (
        <>
          {waiting.length === 0 ? (
            <p className="control-empty">{t("proposals.nonePending")}</p>
          ) : (
            <ul className="control-list" aria-label={t("proposals.list")}>
              {waiting.map((proposal) => (
                <li key={proposal.id}>
                  <ProposalCard workspaceId={workspaceId} proposal={proposal} directory={directory} />
                </li>
              ))}
            </ul>
          )}
          {decided.length > 0 && (
            <>
              <GroupLabel id="control-decided">{t("proposals.decided")}</GroupLabel>
              <ul className="control-list" aria-labelledby="control-decided">
                {decided.map((proposal) => (
                  <li key={proposal.id}>
                    <ProposalCard workspaceId={workspaceId} proposal={proposal} directory={directory} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Screen>
  );
}
