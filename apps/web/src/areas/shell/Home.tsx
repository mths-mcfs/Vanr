import { lazy, Suspense } from "react";
import { useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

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
