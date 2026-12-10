// The approvals page: what the agent asked a person for, each request a group decided in place. A
// request that was waiting while the page is open stays in the list once decided, by this person or
// anyone else, so the decision and its receipt show where it was made. The decided ones open as a
// sub-view (`?show=decided`, with a search over the request, its text and who asked), and the
// "always allow" rules close the page as a group of switches. The approval events refetch the list
// through the client's invalidation table; each group follows its conversation, so people who don't
// decide see the decision land too.
import { useApiQuery } from "@vanr/client/react";
import { EmptyState, Group, Input, Row, Screen } from "@vanr/ui";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useLookup, useMessages } from "../../../i18n/react.tsx";
import { approvalTitle } from "../format.ts";
import { useDirectory, useMe } from "../shared.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { RulesGroup } from "./Rules.tsx";

const Search = z.object({ show: z.enum(["pending", "decided"]).optional() });
const NO_SEARCH: z.infer<typeof Search> = {};
/** Above this many requests the waiting list gets the search field too. */
const SEARCH_FROM = 6;

const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

export function ApprovalsScreen() {
  const t = useMessages("control");
  const shell = useMessages("shell");
  const lookup = useLookup("control");
  const { workspaceId } = useRouteParams("approvals");
  const show = useSearch(Search, NO_SEARCH).show ?? "pending";
  const [query, setQuery] = useState("");
  const typed = useDeferredValue(query.trim());
  const me = useMe(workspaceId);
  const directory = useDirectory(workspaceId);
  const approvals = useApiQuery("listApprovals", { workspaceId });
  const seenPending = useRef(new Set<string>());
  useEffect(() => {
    for (const approval of approvals.data ?? [])
      if (approval.status === "pending") seenPending.current.add(approval.id);
  }, [approvals.data]);
  const channels = useApiQuery("listChannels", { workspaceId });
  useDocumentTitle(shell("route.approvals"));
  const readable = useMemo(
    () => new Set((channels.data ?? []).map((channel) => channel.id)),
    [channels.data],
  );

  const inView = useMemo(
    () =>
      (approvals.data ?? []).filter((approval) =>
        show === "pending"
          ? approval.status === "pending" || seenPending.current.has(approval.id)
          : approval.status !== "pending",
      ),
    [approvals.data, show],
  );
  const shown = useMemo(() => {
    const words = fold(typed).split(/\s+/).filter(Boolean);
    if (words.length === 0) return inView;
    return inView.filter((approval) => {
      const text = fold(
        [
          approvalTitle(approval, lookup),
          directory.agentName(approval.agentId),
          approval.detail,
          approval.why,
        ].join(" "),
      );
      return words.every((word) => text.includes(word));
    });
  }, [inView, typed, lookup, directory]);
  const searching = show === "decided" || inView.length >= SEARCH_FROM || query !== "";

  return (
    <Screen className="control">
      <h1 className="vr-visually-hidden">{shell("route.approvals")}</h1>
      {approvals.isPending ? (
        <ScreenLoading />
      ) : approvals.isError ? (
        <ScreenError
          title={t("approvals.failed")}
          error={approvals.error}
          onRetry={() => void approvals.refetch()}
          namespace="control"
        />
      ) : (
        <>
          {searching && (
            <Input
              type="search"
              className="control-search"
              aria-label={t("search.label")}
              placeholder={t("search.placeholder")}
              value={query}
              maxLength={200}
              onChange={(event) => setQuery(event.target.value)}
            />
          )}
          {shown.length === 0 ? (
            typed !== "" ? (
              <EmptyState
                title={t("empty.search.title", { query: typed })}
                description={t("empty.search.body")}
              />
            ) : (
              <EmptyState title={t(`empty.${show}.title`)} description={t(`empty.${show}.body`)} />
            )
          ) : (
            <ul className="control-list" aria-label={t(`approvals.list.${show}`)}>
              {shown.map((approval) => (
                <li key={approval.id}>
                  <ApprovalCard
                    workspaceId={workspaceId}
                    approval={approval}
                    me={me}
                    directory={directory}
                    readableChannels={readable}
                  />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <Group className="control-elsewhere">
        {show === "pending" ? (
          <Row
            kind="property"
            title={t("approvals.decided")}
            link={<AppLink route="approvals" params={{ workspaceId }} search={{ show: "decided" }} />}
          />
        ) : (
          <Row
            kind="property"
            title={t("approvals.waiting")}
            link={<AppLink route="approvals" params={{ workspaceId }} exact />}
          />
        )}
      </Group>
      {show === "pending" && <RulesGroup workspaceId={workspaceId} directory={directory} />}
    </Screen>
  );
}
