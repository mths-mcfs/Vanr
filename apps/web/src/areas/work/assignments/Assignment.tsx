import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import { Screen } from "@vanr/ui";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { AssignmentPanel, PANEL_VIEWS, type PanelView } from "./Panel.tsx";

const SEARCH = z.object({ view: z.enum(PANEL_VIEWS).optional() });
const NO_VIEW: z.infer<typeof SEARCH> = {};

export function AssignmentScreen() {
  const { workspaceId, assignmentId } = useRouteParams("assignment");
  return (
    <AssignmentView
      key={`${workspaceId}/${assignmentId}`}
      workspaceId={workspaceId}
      assignmentId={assignmentId}
    />
  );
}

function AssignmentView({ workspaceId, assignmentId }: { workspaceId: string; assignmentId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const go = useGo();
  const { view } = useSearch(SEARCH, NO_VIEW);
  const assignment = useApiQuery("getAssignment", { workspaceId, assignmentId });
  useDocumentTitle(assignment.data?.title ?? shell("route.assignment"));
  const heading = <h1 className="vr-visually-hidden">{shell("route.assignment")}</h1>;
  if (assignment.isPending)
    return (
      <>
        {heading}
        <ScreenLoading />
      </>
    );
  if (assignment.isError && isApiError(assignment.error) && assignment.error.status === 404) {
    return (
      <Screen width="narrow" className="work-asg">
        {heading}
        <p className="work-asg__note">{t("asg.page.missing")}</p>
        <AppLink className="app-link" route="assignments" params={{ workspaceId }}>
          {t("asg.page.back")}
        </AppLink>
      </Screen>
    );
  }
  if (assignment.isError && assignment.data === undefined) {
    return (
      <>
        {heading}
        <ScreenError
          title={t("asg.page.failed")}
          error={assignment.error}
          onRetry={() => void assignment.refetch()}
          namespace="work"
        />
      </>
    );
  }
  const open = (next: PanelView | undefined) =>
    void go(
      "assignment",
      { workspaceId, assignmentId },
      { search: next === undefined ? {} : { view: next } },
    );
  return (
    <Screen width={view === "map" ? "wide" : "narrow"} className="work-asg">
      <AssignmentPanel
        workspaceId={workspaceId}
        assignmentId={assignmentId}
        nameAs="h1"
        view={view}
        onView={open}
      />
    </Screen>
  );
}
