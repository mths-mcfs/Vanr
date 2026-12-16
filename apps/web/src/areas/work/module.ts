// The work area: the issues (a board and a list) and one issue's page, the weekly calendar, the routines,
// and the assignments with one assignment's page.
import "../../styles/work.css";
import "../../styles/projects.css";
import "../../styles/projects-board.css";
import "../../styles/projects-calendar.css";
import "../../styles/projects-timeline.css";
import type { AreaModule } from "../../app/areas.ts";
import { AssignmentScreen } from "./assignments/Assignment.tsx";
import { AssignmentsScreen } from "./assignments/Assignments.tsx";
import { CalendarScreen } from "./calendar/Calendar.tsx";
import { IssueScreen } from "./issues/Issue.tsx";
import { IssuesScreen } from "./issues/Issues.tsx";
import { MyWorkScreen } from "./projects/MyWork.tsx";
import { ProjectShellScreen } from "./projects/ProjectShell.tsx";
import { RoutinesScreen } from "./routines/Routines.tsx";

export const screens: AreaModule<"work">["screens"] = {
  myWork: MyWorkScreen,
  issues: IssuesScreen,
  issue: IssueScreen,
  project: ProjectShellScreen,
  calendar: CalendarScreen,
  routines: RoutinesScreen,
  assignments: AssignmentsScreen,
  assignment: AssignmentScreen,
};
