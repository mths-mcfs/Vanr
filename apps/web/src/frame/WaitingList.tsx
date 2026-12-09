// What is waiting on the person: the open requests of their inbox, each one a link to where it is answered.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AppNotification } from "@vanr/contract";
import { AgentSigil, Avatar } from "@vanr/ui";
import { AppLink } from "../app/navigation.tsx";
import { destinationOf } from "../areas/shell/inbox/notices.ts";
import { useMessages } from "../i18n/react.tsx";

/** How many show before the rest is a link to the inbox. */
const SHOWN = 4;

export function WaitingList({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("shell");
  const common = useMessages("common");
  const titleId = "side-waiting";
  const waiting = useApiQuery("listNotifications", {
    workspaceId,
    query: { filter: "waiting", limit: SHOWN },
  });
  const items = waiting.data?.items ?? [];
  if (!waiting.isError && items.length === 0) return null;
  const more = (waiting.data?.counts.waiting ?? 0) - items.length;
  return (
    <section className="side__band" aria-labelledby={titleId}>
      <h2 className="side__band-title" id={titleId}>
        {t("waiting.title")}
      </h2>
      {waiting.isError ? (
        <p className="side__quiet" role="alert">
          {t("waiting.failed")}{" "}
          <button type="button" className="app-link-button" onClick={() => void waiting.refetch()}>
            {common("action.retry")}
          </button>
        </p>
      ) : (
        <ul className="side__group">
          {items.map((notice) => (
            <li key={notice.id}>
              <Waiting notice={notice} workspaceId={workspaceId} />
            </li>
          ))}
          {more > 0 && (
            <li>
              <AppLink
                className="side__link"
                route="notifications"
                params={{ workspaceId }}
                search={{ filter: "waiting" }}
              >
                {t("waiting.more", { count: more })}
              </AppLink>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function Waiting({ notice, workspaceId }: { notice: AppNotification; workspaceId: string }) {
  const inbox = useMessages("inbox");
  const agents = useApiQuery("listAgents", { workspaceId });
  const people = useApiQuery("getPeople", { workspaceId });
  const read = useApiMutation("markNotificationRead", {
    invalidates: () => [
      { method: "listNotifications", args: { workspaceId } },
      { method: "listNotificationCounts", args: { workspaceId } },
    ],
  });
  const actor = notice.actors[0];
  // A sector's own run has no actor: it reads as "someone", never as a missing agent.
  const name =
    (actor === undefined
      ? undefined
      : actor.type === "agent"
        ? agents.data?.find((agent) => agent.id === actor.id)?.name
        : people.data?.find((person) => person.userId === actor.id)?.name) ?? inbox("someone");
  const about = notice.latest.text ?? notice.latest.quote ?? notice.latest.title;
  // A request that leads nowhere else is answered in the inbox.
  const to = destinationOf(notice, workspaceId) ?? { route: "notifications", params: { workspaceId } };
  return (
    <AppLink
      className="side__link side__waiting"
      route={to.route}
      params={to.params}
      onClick={() => {
        if (notice.readAt === null)
          read.mutate({ workspaceId, notificationId: notice.id, body: { read: true } });
      }}
    >
      {actor?.type === "agent" ? (
        <AgentSigil agentId={actor.id} name="" size="md" aria-hidden="true" />
      ) : (
        <Avatar name={name} size="md" aria-hidden="true" />
      )}
      <span className="side__waiting-text">
        <span className="side__waiting-who">
          {name}
          <span className="side__decision" aria-hidden="true" />
        </span>
        <span className="side__waiting-what">{about || inbox(`reason.${notice.reason}`)}</span>
      </span>
    </AppLink>
  );
}
