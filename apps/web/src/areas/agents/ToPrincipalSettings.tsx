// `/agents` and `/agents/new` until their routes retire: the workspace has one agent, its Principal Agent,
// and its settings are where the team and the creation of an agent used to be.
import { useEffect } from "react";
import { useGo, useRouteParams } from "../../app/navigation.tsx";

export function ToPrincipalSettings() {
  const go = useGo();
  // Both addresses take only the workspace.
  const { workspaceId } = useRouteParams("agents");
  useEffect(() => {
    void go("settings", { workspaceId, section: "agent" }, { replace: true });
  }, [go, workspaceId]);
  return null;
}
