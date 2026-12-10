// One assignment, as the assignment page shows it (and as the chat can mount it beside a conversation). It
// opens with its identity: a tile in the tone of where it lives, what was asked, who asked and when, and its
// state, with start, pause, resume, stop and close for whoever may act. Below: what was asked in full, what
// waits on people, what it produced, and its steps. The trail, the people, the files, how it runs and the map
// of its steps are sub-views, opened from rows. The assignment's channel is followed, so its events refetch
// what they change.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Assignment } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Radio,
  RadioGroup,
  Row,
  Switch,
  Textarea,
  Tile,
} from "@vanr/ui";
import { ArrowLeft, ClipboardList } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useChannelSubscription } from "../../../realtime/react.tsx";
import { type Actors, useActors, useOutcome } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { RichText } from "../RichText.tsx";
import { Files, type LimitsDraft, People, Settings, Steps, Trail, Waiting } from "./PanelParts.tsx";
import {
  assignmentKeys,
  CLOSE_NOTE_MAX,
  isClosedAssignment,
  pendingOf,
  useStatus,
  useWhere,
} from "./shared.tsx";

const AssignmentGraph = lazy(() => import("./AssignmentGraph.tsx"));

/** The sub-views of an assignment, each opened from a row of its page. */
export const PANEL_VIEWS = ["trail", "people", "files", "settings", "map"] as const;
export type PanelView = (typeof PANEL_VIEWS)[number];

type ViewControl = {
  /** The open sub-view; none is the assignment itself. Left out, the panel keeps it itself. */
  view?: PanelView | undefined;
  onView?: (view: PanelView | undefined) => void;
};

export function AssignmentPanel({
  workspaceId,
  assignmentId,
  nameAs = "h2",
  ...control
}: ViewControl & {
  workspaceId: string;
  assignmentId: string;
  /** The heading level of the assignment's name: h1 when the panel is the page. */
  nameAs?: "h1" | "h2";
}) {
  const t = useMessages("work");
  const actors = useActors(workspaceId);
  const assignment = useApiQuery("getAssignment", { workspaceId, assignmentId });
  useChannelSubscription(assignment.data?.channelId);
  if (assignment.isPending) return <PartLoading />;
  if (assignment.isError && assignment.data === undefined) {
    return (
      <PartError
        title={t("asg.page.failed")}
        error={assignment.error}
        onRetry={() => void assignment.refetch()}
      />
    );
  }
  // A body per assignment: what was typed, the trail read so far, the open sub-view and dialog stay with theirs.
  return (
    <PanelBody
      key={`${workspaceId}/${assignmentId}`}
      workspaceId={workspaceId}
      assignment={assignment.data}
      actors={actors}
      nameAs={nameAs}
      {...control}
    />
  );
}

function PanelBody({
  workspaceId,
  assignment,
  actors,
  nameAs,
  view: shownView,
  onView,
}: ViewControl & {
  workspaceId: string;
  assignment: Assignment;
  actors: Actors;
  nameAs: "h1" | "h2";
}) {
  const t = useMessages("work");
  const [ownView, setOwnView] = useState<PanelView | undefined>(undefined);
  const view = onView === undefined ? ownView : shownView;
  const open = onView ?? setOwnView;
  const [closing, setClosing] = useState(false);
  const [limitsDraft, setLimitsDraft] = useState<LimitsDraft | null>(null);
  const rights = {
    act: assignment.actionable,
    comment: assignment.role !== null && assignment.role !== "view",
  };
  const part = { workspaceId, assignment };
  const back = (
    <button type="button" className="work-asg__back" onClick={() => open(undefined)}>
      <ArrowLeft size={14} aria-hidden="true" />
      {assignment.title}
    </button>
  );

  return (
    <section className="work-asg-page" aria-label={t("asg.panel")}>
      {view === undefined ? (
        <>
          <Identity {...part} actors={actors} nameAs={nameAs} onClose={() => setClosing(true)} />
          {assignment.goal.trim() !== assignment.title.trim() && (
            <Text label={t("asg.section.asked")} paragraphs={[assignment.goal]} />
          )}
          <Waiting {...part} rights={rights} />
          {assignment.findings.length > 0 && (
            <Text label={t("asg.section.produced")} paragraphs={assignment.findings} />
          )}
          <Steps {...part} />
          <Group list label={t("asg.section.more")}>
            <Row
              title={t("asg.view.trail")}
              {...(assignment.unseen > 0 && {
                value: t("asg.trail.new", { count: assignment.unseen }),
                valueTone: "strong" as const,
              })}
              trailing="chevron"
              onClick={() => open("trail")}
            />
            <Row title={t("asg.view.people")} trailing="chevron" onClick={() => open("people")} />
            <Row title={t("asg.view.files")} trailing="chevron" onClick={() => open("files")} />
            <Row title={t("asg.view.settings")} trailing="chevron" onClick={() => open("settings")} />
            <Row title={t("asg.view.map")} trailing="chevron" onClick={() => open("map")} />
          </Group>
        </>
      ) : (
        <>
          {/* A sub-view still names the assignment as the page's heading, out of sight: its way back shows it. */}
          {nameAs === "h1" && <h1 className="vr-visually-hidden">{assignment.title}</h1>}
          {back}
          {view === "trail" && <Trail {...part} actors={actors} />}
          {view === "people" && <People {...part} />}
          {view === "files" && <Files {...part} />}
          {view === "settings" && <Settings {...part} draft={limitsDraft} onDraft={setLimitsDraft} />}
          {view === "map" && (
            <Suspense fallback={<PartLoading />}>
              <AssignmentGraph workspaceId={workspaceId} assignment={assignment} />
            </Suspense>
          )}
        </>
      )}
      {closing && (
        <CloseDialog workspaceId={workspaceId} assignment={assignment} onClose={() => setClosing(false)} />
      )}
    </section>
  );
}

/** A labelled piece of text at reading width: what was asked, what it produced. */
function Text({ label, paragraphs }: { label: string; paragraphs: readonly string[] }) {
  return (
    <section className="work-asg__text" aria-label={label}>
      <h2 className="vr-group-label">{label}</h2>
      {paragraphs.map((paragraph, at) => (
        // The findings are a list the agent only appends to: their place is their identity.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <RichText key={at} text={paragraph} />
      ))}
    </section>
  );
}

/**
 * The first group: the tile, what was asked, who asked and when (and where it lives), its state; then the
 * facts that matter right now, and the actions of whoever may act.
 */
function Identity({
  workspaceId,
  assignment,
  actors,
  nameAs,
  onClose,
}: {
  workspaceId: string;
  assignment: Assignment;
  actors: Actors;
  nameAs: "h1" | "h2";
  onClose: () => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const ago = useRelativeTime();
  const outcome = useOutcome();
  const where = useWhere(workspaceId)(assignment.channelId);
  const status = useStatus();
  const act = useApiMutation("runActionOnAssignment", {
    invalidates: () => assignmentKeys(workspaceId, assignment.id),
    onError: (error) => outcome.failed(error),
  });
  const run = (action: "start" | "pause" | "resume" | "stop") =>
    act.mutate(
      { workspaceId, assignmentId: assignment.id, action },
      {
        onSuccess: (answer) => {
          if (action === "stop") outcome.done(t("asg.stopped", { count: answer.canceledJobs ?? 0 }));
          else
            outcome.done(
              t(action === "start" ? "asg.started" : action === "pause" ? "asg.paused" : "asg.resumed"),
            );
        },
      },
    );
  const closed = isClosedAssignment(assignment);
  const { open, waiting } = pendingOf(assignment);
  const due = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  return (
    <>
      <Group>
        <IdentityRow
          tile={<Tile tone={where.tone} icon={ClipboardList} />}
          name={assignment.title}
          nameAs={nameAs}
          description={t("asg.asked", {
            who: actors.name({ type: "person", id: assignment.ownerId }),
            when: ago(assignment.createdAt),
            where: where.label,
          })}
          // What waits on the person says so on its own group below: here, the assignment's own state.
          value={status(assignment)}
        />
        {assignment.role !== null && (
          <Row kind="property" title={t("asg.role")} value={t(`asg.role.${assignment.role}`)} />
        )}
        {/* Who may answer sees "waits for you" above; anyone else sees how much is open. */}
        {waiting === 0 && open > 0 && <Row kind="property" title={t("asg.openItems")} value={open} />}
        {assignment.runningJobs > 0 && (
          <Row
            kind="property"
            title={t("asg.running")}
            value={t("asg.jobs", { count: assignment.runningJobs })}
          />
        )}
        {assignment.dueAt !== null && (
          <Row
            kind="property"
            title={t("asg.dueAt")}
            value={
              assignment.overdue
                ? t("asg.overdue", { when: due.format(new Date(assignment.dueAt)) })
                : due.format(new Date(assignment.dueAt))
            }
          />
        )}
        {assignment.ceiling !== null && (
          <Row kind="property" title={t("asg.ceiling")} value={t(`asg.limit.${assignment.ceiling}`)} />
        )}
        {assignment.stale && assignment.lastTouchedAt !== null && (
          <Row kind="property" title={t("asg.stale")} value={ago(assignment.lastTouchedAt)} />
        )}
        {assignment.actionable && !closed && (
          <GroupActions>
            {assignment.runningJobs > 0 && (
              <Button variant="quiet" disabled={act.isPending} onClick={() => run("stop")}>
                {t("asg.stop")}
              </Button>
            )}
            {assignment.status === "active" && (
              <Button variant="quiet" loading={act.isPending} onClick={() => run("pause")}>
                {t("asg.pause")}
              </Button>
            )}
            <Button variant="quiet" onClick={onClose}>
              {t("asg.close")}
            </Button>
            {assignment.status === "proposed" && (
              <Button variant="primary" loading={act.isPending} onClick={() => run("start")}>
                {t("asg.start")}
              </Button>
            )}
            {assignment.status === "paused" && (
              <Button variant="primary" loading={act.isPending} onClick={() => run("resume")}>
                {t("asg.resume")}
              </Button>
            )}
          </GroupActions>
        )}
      </Group>
      {assignment.pendingQuestion !== null && (
        <p className="work-asg__aside">{t("asg.question", { question: assignment.pendingQuestion })}</p>
      )}
      {!assignment.actionable && <p className="work-asg__aside">{t("asg.readOnly")}</p>}
    </>
  );
}

function CloseDialog({
  workspaceId,
  assignment,
  onClose,
}: {
  workspaceId: string;
  assignment: Assignment;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const outcome = useOutcome();
  const [ended, setEnded] = useState<"done" | "canceled">("done");
  const [note, setNote] = useState("");
  const [toWiki, setToWiki] = useState(false);
  const close = useApiMutation("closeAssignment", {
    invalidates: () => assignmentKeys(workspaceId, assignment.id),
    onError: (error) => outcome.failed(error),
  });
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("asg.close.title")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={close.isPending}
              onClick={() =>
                close.mutate(
                  {
                    workspaceId,
                    assignmentId: assignment.id,
                    body: {
                      outcome: ended,
                      copyToWiki: toWiki,
                      ...(note.trim() !== "" && { note: note.trim() }),
                    },
                  },
                  {
                    onSuccess: () => {
                      outcome.done(t("asg.closed"));
                      onClose();
                    },
                  },
                )
              }
            >
              {t("asg.close.submit")}
            </Button>
          </>
        }
      >
        <div className="work-form">
          {assignment.runningJobs > 0 && (
            <Callout tone="warning">{t("asg.close.running", { count: assignment.runningJobs })}</Callout>
          )}
          <RadioGroup
            aria-label={t("asg.close.outcome")}
            value={ended}
            onValueChange={(value) => setEnded(value === "canceled" ? "canceled" : "done")}
          >
            <Radio value="done" label={t("asg.close.done")} />
            <Radio value="canceled" label={t("asg.close.canceled")} />
          </RadioGroup>
          <Field
            label={t("asg.close.note")}
            hint={t("asg.close.noteHint", { count: note.length, max: CLOSE_NOTE_MAX })}
          >
            <Textarea
              rows={3}
              value={note}
              maxLength={CLOSE_NOTE_MAX}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
          <Switch label={t("asg.close.wiki")} checked={toWiki} onCheckedChange={setToWiki} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
