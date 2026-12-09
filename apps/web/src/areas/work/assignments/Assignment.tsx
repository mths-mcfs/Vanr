// One assignment's page: its panel at reading width, with the open sub-view (trail, people, files, how it
// runs, the map of its steps) in the address, so the browser's back closes it. One the person can't see (a
// private channel they don't read, or none at all) reads as an assignment that isn't here.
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
  if (assignment.isPending) return <ScreenLoading />;
  if (assignment.isError && isApiError(assignment.error) && assignment.error.status === 404) {
    return (
      <Screen width="narrow" className="work-asg">
        <h1 className="vr-visually-hidden">{shell("route.assignment")}</h1>
        <p className="work-asg__note">{t("asg.page.missing")}</p>
        <AppLink className="app-link" route="assignments" params={{ workspaceId }}>
          {t("asg.page.back")}
        </AppLink>
      </Screen>
    );
  }
  if (assignment.isError && assignment.data === undefined) {
    return (
      <ScreenError
        title={t("asg.page.failed")}
        error={assignment.error}
        onRetry={() => void assignment.refetch()}
        namespace="work"
      />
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
