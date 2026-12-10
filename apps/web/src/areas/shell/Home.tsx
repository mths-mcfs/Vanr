// The start of a workspace: the composer of the Principal Agent and three things to ask it, nothing else.
// What waits for the person is counted on the rail, the runs live in the agent's column, the sectors in
// their own place: none of it is repeated here, and nothing greets. The first message opens a thread with
// the agent. The workspace's name heads the page for screen readers only.
import { lazy, Suspense } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

/** The chat area draws the start; it loads with the home, not with the shell. */
const PrincipalStart = lazy(() =>
  import("../chat/Principal.tsx").then((module) => ({ default: module.PrincipalStart })),
);

export function HomeScreen() {
  const t = useMessages("shell");
  const { workspaceId } = useRouteParams("home");
  const { me } = useSession();
  const workspace = me?.workspaces.find((candidate) => candidate.id === workspaceId);
  return (
    <>
      <h1 className="vr-visually-hidden">{workspace?.name ?? t("route.home")}</h1>
      <Suspense fallback={<ScreenLoading />}>
        <PrincipalStart key={workspaceId} workspaceId={workspaceId} title={t("route.home")} />
      </Suspense>
    </>
  );
}
