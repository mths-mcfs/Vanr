// `/agents` and `/agents/new` until their routes retire: the workspace has one agent, its Principal Agent.
// Whoever manages agents lands on its settings, where the team and the creation of an agent used to be;
// anyone else, on its own place, since the settings section is closed to them.
import { can } from "@vanr/contract";
import { useEffect } from "react";
import { useGo, useRouteParams } from "../../app/navigation.tsx";
import { useSession } from "../../session/react.tsx";

export function ToPrincipalSettings() {
  const go = useGo();
  const { me } = useSession();
  // Both addresses take only the workspace.
  const { workspaceId } = useRouteParams("agents");
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const manages = can(role, "manage_agents");
  useEffect(() => {
    if (manages) void go("settings", { workspaceId, section: "agent" }, { replace: true });
    else void go("principal", { workspaceId }, { replace: true });
  }, [go, manages, workspaceId]);
  return null;
}
