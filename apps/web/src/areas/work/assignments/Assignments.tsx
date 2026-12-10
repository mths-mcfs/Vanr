// The assignments the person can see, as groups of rows by state: the running ones, the ones waiting on the
// person, and the closed ones folded away until asked for. A row says what was asked, where it lives (its
// sector, or its channel) and its state. The search waits for the typing to pause and runs on the server.
// A new assignment opens on its page.
import { useApiQuery } from "@vanr/client/react";
import type { Assignment } from "@vanr/contract";
import { Button, Group, Input, Row, Screen } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { NewAssignmentDialog } from "./NewAssignment.tsx";
import { useStatus, useWaitsOn, useWhere, type Where } from "./shared.tsx";

const SEARCH_PAUSE_MS = 250;

export function AssignmentsScreen() {
  const { workspaceId } = useRouteParams("assignments");
  return <AssignmentsView key={workspaceId} workspaceId={workspaceId} />;
}

function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function AssignmentsView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const where = useWhere(workspaceId);
  const [text, setText] = useState("");
  const q = useSettled(text.trim(), SEARCH_PAUSE_MS);
  const [creating, setCreating] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  useDocumentTitle(shell("route.assignments"));
  // Each group is the server's own answer for its state; a new search keeps the rows shown until it answers.
  const open = useApiQuery(
    "listAssignments",
    { workspaceId, query: { status: "open", ...(q !== "" && { q }) } },
    { placeholderData: (previous) => previous },
  );
  const waiting = useApiQuery(
    "listAssignments",
    { workspaceId, query: { status: "blocked_on_you", ...(q !== "" && { q }) } },
    { placeholderData: (previous) => previous },
  );
  const closed = useApiQuery(
    "listAssignments",
    { workspaceId, query: { status: "closed", ...(q !== "" && { q }) } },
    // A search looks in the closed ones too, folded or not.
    { placeholderData: (previous) => previous, enabled: showClosed || q !== "" },
  );

  // The page keeps its one level-1 heading in every state, out of sight: the rows say the rest.
  const heading = <h1 className="vr-visually-hidden">{shell("route.assignments")}</h1>;
  const failed = [open, waiting].find((list) => list.isError && list.data === undefined);
  if (failed !== undefined) {
    return (
      <>
        {heading}
        <ScreenError
          title={t("asg.failed")}
          error={failed.error}
          onRetry={() => {
            void open.refetch();
            void waiting.refetch();
          }}
          namespace="work"
        />
      </>
    );
  }
  if (open.data === undefined || waiting.data === undefined)
    return (
      <>
        {heading}
        <ScreenLoading />
      </>
    );
  const { counts } = open.data;
  const nothingYet = counts.active + counts.closed === 0 && q === "";
  const waitingIds = new Set(waiting.data.assignments.map((assignment) => assignment.id));
  const running = open.data.assignments.filter((assignment) => !waitingIds.has(assignment.id));
  const closedOpen = showClosed || q !== "";
  const closedMatches = closed.data?.assignments ?? [];
  // The count of closed ones is of all of them, whatever the search: it says whether there is any to wait for.
  const closedSearched = closed.data !== undefined || counts.closed === 0;
  const nothingMatches =
    q !== "" && running.length === 0 && waitingIds.size === 0 && closedSearched && closedMatches.length === 0;
  const closedShown =
    counts.closed > 0 && !(q !== "" && closed.data !== undefined && closedMatches.length === 0);
  const add = (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>
      {t("asg.new")}
    </Button>
  );
  const rows = (assignments: Assignment[], waits: boolean) =>
    assignments.map((assignment) => (
      <AssignmentRow
        key={assignment.id}
        workspaceId={workspaceId}
        assignment={assignment}
        where={where(assignment.channelId)}
        waits={waits}
      />
    ));

  return (
    <Screen className="work-asg">
      {heading}
      <div className="work-asg__bar">
        {!nothingYet && (
          <Input
            type="search"
            className="work-asg__search"
            aria-label={t("asg.search")}
            placeholder={t("asg.search")}
            value={text}
            maxLength={200}
            onChange={(event) => setText(event.target.value)}
          />
        )}
        {add}
      </div>
      {nothingYet ? (
        <p className="work-asg__note">{t("asg.empty")}</p>
      ) : (
        <>
          {nothingMatches && <p className="work-asg__note">{t("asg.none")}</p>}
          {running.length > 0 && (
            <Group list label={t("asg.group.running")}>
              {rows(running, false)}
            </Group>
          )}
          {waiting.data.assignments.length > 0 && (
            <Group list label={t("asg.group.waiting")}>
              {rows(waiting.data.assignments, true)}
            </Group>
          )}
          {closedShown && (
            <Group label={t("asg.group.closed")} list={closedOpen && closed.data !== undefined}>
              {!closedOpen ? (
                <Row
                  title={t("asg.closed.show", { count: counts.closed })}
                  trailing="chevron"
                  onClick={() => setShowClosed(true)}
                />
              ) : closed.data === undefined ? (
                closed.isError ? (
                  <PartError
                    title={t("asg.failed")}
                    error={closed.error}
                    onRetry={() => void closed.refetch()}
                  />
                ) : (
                  <PartLoading />
                )
              ) : (
                rows(closedMatches, false)
              )}
            </Group>
          )}
        </>
      )}
      {creating && <NewAssignmentDialog workspaceId={workspaceId} onClose={() => setCreating(false)} />}
    </Screen>
  );
}

/** One assignment: what was asked, where it lives, and its state ("waits for you" in the decision tone). */
function AssignmentRow({
  workspaceId,
  assignment,
  where,
  waits,
}: {
  workspaceId: string;
  assignment: Assignment;
  where: Where;
  waits: boolean;
}) {
  const status = useStatus();
  const waitsOn = useWaitsOn();
  return (
    <Row
      title={assignment.title}
      detail={where.label}
      // Under "Waiting for you" the value says what waits, not again that something does.
      {...(waits
        ? { value: waitsOn(assignment), valueTone: "decision" as const }
        : { value: status(assignment) })}
      link={<AppLink route="assignment" params={{ workspaceId, assignmentId: assignment.id }} />}
    />
  );
}
