// One issue, as one column of groups: its identity (the sector's tile, the title, its number and who opened
// it, the column it is in), the description on the sheet, then its details as rows edited in place (who has it, the
// priority, the due date, the sector, the typed fields), the workspace's agent and its sessions, a triage that
// waits, the acceptance criteria, what it is tied to, and the activity as a calm log with the comment box. The
// same detail opens in the board's peek. A number that isn't one, or an issue the person can't see, reads as
// an issue that isn't here.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueActivity, IssueColumn, IssuePatch, IssuePriority, Sector } from "@vanr/contract";
import {
  Button,
  Chip,
  Group,
  IdentityRow,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
  SECTOR_TONES,
  type SectorTone,
  Select,
  SelectItem,
  Textarea,
  Tile,
} from "@vanr/ui";
import { ArrowUp, Check, CircleDot, MoreHorizontal, Settings2, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useDraft } from "../../../session/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { RichText } from "../RichText.tsx";
import { Triage, useSuggestTriage } from "./Ai.tsx";
import { Criteria } from "./Criteria.tsx";
import { AgentPart } from "./Delegation.tsx";
import { FieldsDialog, IssueFields } from "./Fields.tsx";
import { Relations } from "./Relations.tsx";
import {
  type Actors,
  COMMENT_MAX,
  ISSUES_REFRESH_MS,
  NOBODY,
  Part,
  PartLevel,
  PRIORITIES,
  STAGES,
  useActors,
  useColumnName,
  useMyId,
  useOutcome,
} from "./shared.tsx";

const NUMBER = /^[1-9][0-9]{0,9}$/;

export function IssueScreen() {
  const { workspaceId, issueSeq } = useRouteParams("issue");
  return <IssueView key={`${workspaceId}/${issueSeq}`} workspaceId={workspaceId} issueSeq={issueSeq} />;
}

/** No issue at this number for this person: what that means, in one sentence, and the way back. */
function Missing({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  return (
    <Screen width="narrow" className="work-issue">
      <h1 className="vr-visually-hidden">{shell("route.issue")}</h1>
      <div className="work-issue__missing">
        <p className="work-issue__lead">{t("issue.missing.title")}</p>
        <p className="work-issue__quiet">{t("issue.missing.body")}</p>
      </div>
      <Group>
        <Row title={t("issue.back")} link={<AppLink route="issues" params={{ workspaceId }} />} />
      </Group>
    </Screen>
  );
}

function IssueView({ workspaceId, issueSeq }: { workspaceId: string; issueSeq: string }) {
  const t = useMessages("work");
  const valid = NUMBER.test(issueSeq);
  const issue = useApiQuery(
    "getIssueBySeq",
    { workspaceId, issueSeq },
    { enabled: valid, refetchInterval: ISSUES_REFRESH_MS },
  );
  const shell = useMessages("shell");
  useDocumentTitle(
    issue.data === undefined ? shell("route.issue") : `#${issue.data.number} ${issue.data.title}`,
  );
  if (!valid) return <Missing workspaceId={workspaceId} />;
  if (issue.isPending) return <ScreenLoading />;
  // A 404 on a later read (the issue went, or its channel was left) wins over what was read before.
  if (issue.isError && isApiError(issue.error) && issue.error.status === 404)
    return <Missing workspaceId={workspaceId} />;
  if (issue.isError && issue.data === undefined) {
    return (
      <ScreenError
        title={t("issue.failed")}
        error={issue.error}
        onRetry={() => void issue.refetch()}
        namespace="work"
      />
    );
  }
  return (
    <Screen width="narrow" className="work-issue">
      <IssueDetail workspaceId={workspaceId} issue={issue.data} />
    </Screen>
  );
}

/** A sector's tone, the same on every screen: picked from its id. */
function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

/** The sector an issue belongs to: the one its channel is the exception chat of. Null for none or unknown. */
function useIssueSector(workspaceId: string, channelId: string | null): Sector | null {
  const channels = useApiQuery("listChannels", { workspaceId }, { enabled: channelId !== null });
  const sectorId = channels.data?.find((channel) => channel.id === channelId)?.sectorId ?? null;
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} }, { enabled: sectorId !== null });
  if (sectorId === null) return null;
  return sectors.data?.find((sector) => sector.id === sectorId) ?? null;
}

/** An issue as a whole, on its page and in the board's peek (where it also has "open" and "close"). */
export function IssueDetail({
  workspaceId,
  issue,
  columns: providedColumns,
  peek,
  onClose,
}: {
  workspaceId: string;
  issue: Issue;
  columns?: readonly IssueColumn[];
  peek?: boolean;
  onClose?: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const actors = useActors(workspaceId);
  const providedMatches = providedColumns?.some((column) => column.id === issue.columnId) ?? false;
  const projectId = issue.projectId ?? null;
  const workspaceColumns = useApiQuery(
    "listIssueColumns",
    { workspaceId },
    { enabled: !providedMatches && projectId === null },
  );
  const projectColumns = useApiQuery(
    "listProjectStatuses",
    { workspaceId, projectId: projectId ?? "" },
    { enabled: !providedMatches && projectId !== null },
  );
  const columnsQuery = projectId !== null ? projectColumns : workspaceColumns;
  const columnsList = providedMatches ? providedColumns : columnsQuery.data;
  const resolvedMatches = columnsList?.some((column) => column.id === issue.columnId) ?? false;
  const mutableColumns = resolvedMatches && columnsList !== undefined ? [...columnsList] : [];
  const fields = useApiQuery("listIssueFields", { workspaceId });
  const sector = useIssueSector(workspaceId, issue.channelId);
  const triage = useSuggestTriage(workspaceId, issue);
  const outcome = useOutcome();
  const [managing, setManaging] = useState(false);
  const refreshes = () => [
    { method: "getIssueBySeq" as const, args: { workspaceId, issueSeq: String(issue.number) } },
    { method: "getIssueActivity" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssueSessions" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssues" as const, args: { workspaceId } },
    ...(projectId !== null
      ? [
          { method: "getProject" as const, args: { workspaceId, projectId } },
          { method: "listProjects" as const, args: { workspaceId } },
        ]
      : []),
  ];
  const update = useApiMutation("updateIssue", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const patch = (body: IssuePatch) =>
    update.mutate(
      { workspaceId, issueId: issue.id, body },
      { onSuccess: () => outcome.done(t("issue.saved")) },
    );
  const columnName = useColumnName();
  const ago = useRelativeTime();
  const busy = update.isPending;

  return (
    <PartLevel.Provider value={peek ? "h3" : "h2"}>
      <div className={peek ? "work-detail work-detail--peek" : "work-detail"}>
        {peek && (
          <div className="work-detail__actions">
            <AppLink
              className="app-link"
              route="issue"
              params={{ workspaceId, issueSeq: String(issue.number) }}
            >
              {t("peek.open")}
            </AppLink>
            <Button
              size="sm"
              variant="ghost"
              icon={<X size={14} />}
              aria-label={common("action.close")}
              onClick={onClose}
            />
          </div>
        )}
        <Group>
          <IdentityRow
            className="work-issue__identity"
            tile={<Tile tone={sector === null ? "ink" : sectorTone(sector.id)} icon={CircleDot} />}
            name={issue.title}
            nameAs={peek ? "h2" : "h1"}
            // The stage is the column control's; the sentence says what the page says nowhere else.
            description={t("issue.sentence", {
              number: issue.number,
              name: actors.name(issue.createdBy),
              when: ago(issue.createdAt),
            })}
            trailing={
              <>
                {columnsList !== undefined &&
                  (resolvedMatches ? (
                    <Select
                      size="sm"
                      className="work-issue__state"
                      aria-label={t("issue.column")}
                      value={issue.columnId}
                      disabled={busy}
                      onValueChange={(columnId) => patch({ columnId })}
                    >
                      {columnsList.map((each: IssueColumn) => (
                        <SelectItem key={each.id} value={each.id}>
                          {columnName(each)}
                        </SelectItem>
                      ))}
                    </Select>
                  ) : (
                    <Chip className="work-pill">{t(`stage.${issue.status}`)}</Chip>
                  ))}
                <Menu>
                  <MenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<MoreHorizontal size={16} />}
                      aria-label={t("issue.more")}
                    />
                  </MenuTrigger>
                  <MenuContent align="end">
                    {triage !== null && (
                      <MenuItem icon={<Sparkles size={14} />} disabled={triage.pending} onSelect={triage.run}>
                        {t("triage.suggest")}
                      </MenuItem>
                    )}
                    <MenuItem icon={<Settings2 size={14} />} onSelect={() => setManaging(true)}>
                      {t("fields.manage")}
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </>
            }
          />
        </Group>
        {!providedMatches && columnsQuery.isError && columnsQuery.data === undefined && (
          <PartError
            title={t("issue.columnsFailed")}
            error={columnsQuery.error}
            onRetry={() => void columnsQuery.refetch()}
          />
        )}
        <div className="work-issue__description">
          {issue.description.trim() === "" ? (
            <p className="work-issue__quiet">{t("issue.noDescription")}</p>
          ) : (
            <RichText text={issue.description} />
          )}
        </div>
        <Triage
          key={issue.triage?.at ?? "none"}
          issue={issue}
          actors={actors}
          columns={mutableColumns}
          busy={busy}
          onPatch={patch}
        />
        <Part label={t("issue.details")}>
          <Group>
            <Row
              kind="property"
              className="work-issue__edit"
              title={t("issue.assignee")}
              value={
                <Select
                  size="sm"
                  aria-label={t("issue.assignee")}
                  value={issue.assignee === null ? NOBODY : issue.assignee.id}
                  disabled={busy}
                  onValueChange={(value) =>
                    patch({ assignee: value === NOBODY ? null : { type: "person", id: value } })
                  }
                >
                  <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
                  {issue.assignee !== null &&
                    !actors.people.some((person) => person.id === issue.assignee?.id) && (
                      <SelectItem value={issue.assignee.id}>{actors.name(issue.assignee)}</SelectItem>
                    )}
                  {actors.people.map((person) => (
                    <SelectItem key={person.id} value={person.id}>
                      {person.name}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              className="work-issue__edit"
              title={t("issue.priority")}
              value={
                <Select
                  size="sm"
                  aria-label={t("issue.priority")}
                  value={issue.priority}
                  disabled={busy}
                  onValueChange={(value) => {
                    const priority: IssuePriority | undefined = PRIORITIES.find((level) => level === value);
                    if (priority !== undefined) patch({ priority });
                  }}
                >
                  {PRIORITIES.map((level) => (
                    <SelectItem key={level} value={level}>
                      {t(`priority.${level}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <DueDate
              key={issue.dueDate ?? ""}
              saved={issue.dueDate}
              onSave={(dueDate) => patch({ dueDate })}
            />
            {sector === null ? (
              <Row kind="property" title={t("issue.sector")} value={t("issue.noSector")} />
            ) : (
              <Row
                kind="property"
                title={t("issue.sector")}
                value={sector.name}
                link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
              />
            )}
            <IssueFields
              issue={issue}
              fields={fields.data ?? []}
              actors={actors}
              busy={busy}
              onPatch={patch}
            />
          </Group>
        </Part>
        <AgentPart workspaceId={workspaceId} issue={issue} actors={actors} busy={busy} onPatch={patch} />
        <Criteria workspaceId={workspaceId} issue={issue} actors={actors} />
        <Relations workspaceId={workspaceId} issue={issue} columns={mutableColumns} actors={actors} />
        <Activity workspaceId={workspaceId} issue={issue} actors={actors} />
        {managing && (
          <FieldsDialog
            workspaceId={workspaceId}
            fields={fields.data ?? []}
            onClose={() => setManaging(false)}
          />
        )}
      </div>
    </PartLevel.Provider>
  );
}

/** The due date, saved when the field is left: a date typed part by part isn't saved half done. */
function DueDate({ saved, onSave }: { saved: string | null; onSave: (date: string | null) => void }) {
  const t = useMessages("work");
  const [value, setValue] = useState(saved ?? "");
  return (
    <Row
      kind="property"
      className="work-issue__edit"
      title={t("issue.due")}
      value={
        <Input
          size="sm"
          type="date"
          aria-label={t("issue.due")}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => {
            const next = value === "" ? null : value;
            if (next !== saved) onSave(next);
          }}
        />
      }
    />
  );
}

/** What happened on the issue as a calm log: events as quiet lines, comments as conversation, then the box. */
function Activity({ workspaceId, issue, actors }: { workspaceId: string; issue: Issue; actors: Actors }) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const outcome = useOutcome();
  const me = useMyId();
  const activity = useApiQuery(
    "getIssueActivity",
    { workspaceId, issueId: issue.id },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  const [text, setText, discard] = useDraft(`work.issue-comment.${issue.id}`);
  const comment = useApiMutation("createIssueComment", {
    invalidates: () => [{ method: "getIssueActivity", args: { workspaceId, issueId: issue.id } }],
    onError: (error) => outcome.failed(error),
  });
  const line = useActivityLine(actors);
  const send = () => {
    const body = text.trim();
    if (body === "" || comment.isPending) return;
    comment.mutate(
      { workspaceId, issueId: issue.id, body: { text: body } },
      {
        onSuccess: () => {
          setText("");
          discard();
          outcome.done(t("issue.commented"));
        },
      },
    );
  };

  return (
    <Part label={t("issue.activity")}>
      {activity.isPending ? (
        <PartLoading />
      ) : activity.isError && activity.data === undefined ? (
        <PartError
          title={t("issue.activityFailed")}
          error={activity.error}
          onRetry={() => void activity.refetch()}
        />
      ) : activity.data.length === 0 ? (
        <p className="work-issue__quiet">{t("issue.noActivity")}</p>
      ) : (
        <ol className="work-log">
          {activity.data.map((entry) =>
            entry.kind === "comment" ? (
              <li
                key={entry.id}
                className={
                  entry.author.type === "person" && entry.author.id === me
                    ? "work-log__comment is-mine"
                    : "work-log__comment"
                }
              >
                <p className="work-log__who">
                  <span>{actors.name(entry.author)}</span>
                  <time dateTime={entry.createdAt}>{ago(entry.createdAt)}</time>
                </p>
                <div className="work-log__text">
                  <RichText text={entry.text} />
                </div>
              </li>
            ) : (
              <li key={entry.id} className="work-log__event">
                <Check size={14} aria-hidden="true" />
                <span>{line(entry)}</span>
                <time dateTime={entry.createdAt}>{ago(entry.createdAt)}</time>
              </li>
            ),
          )}
        </ol>
      )}
      <form
        className="work-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <Textarea
          className="work-composer__field"
          rows={2}
          aria-label={t("issue.comment")}
          value={text}
          maxLength={COMMENT_MAX}
          placeholder={t("issue.commentPlaceholder")}
          // What is typed while it goes out would be emptied with what went out.
          disabled={comment.isPending}
          onChange={(event) => setText(event.target.value)}
        />
        <Button
          className="work-composer__send"
          variant="primary"
          size="sm"
          type="submit"
          icon={<ArrowUp size={16} />}
          aria-label={t("issue.commentSend")}
          disabled={text.trim() === ""}
          loading={comment.isPending}
        />
      </form>
    </Part>
  );
}

/** A timeline event in the reader's language: the stages, priorities and people named, not coded. */
function useActivityLine(actors: Actors) {
  const t = useMessages("work");
  const stage = (value: unknown) => {
    const known = STAGES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`stage.${known}`);
  };
  const priority = (value: unknown) => {
    const known = PRIORITIES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`priority.${known}`);
  };
  return (entry: IssueActivity): string => {
    const who = actors.name(entry.author);
    const vars = entry.textVars ?? {};
    const text = (name: string) => String(vars[name] ?? "");
    switch (entry.event) {
      case "created":
        return t("event.created", { who });
      case "title":
        return t("event.title", { who, to: text("to") });
      case "description":
        return t("event.description", { who });
      case "status":
        return t("event.status", { who, from: stage(vars.from), to: stage(vars.to) });
      case "column":
        // A column with no name of its own is saved under its stage.
        return t("event.column", { who, column: stage(vars.column) });
      case "assigned": {
        const type = vars.type === "agent" ? "agent" : "person";
        return t("event.assigned", { who, to: actors.name({ type, id: text("id") }) });
      }
      case "unassigned":
        return t("event.unassigned", { who });
      case "priority":
        return t("event.priority", { who, from: priority(vars.from), to: priority(vars.to) });
      case "due":
        return text("date") === ""
          ? t("event.dueCleared", { who })
          : t("event.due", { who, date: text("date") });
      case "labels":
        return t("event.labels", { who });
      case "criterion_done":
        return t("event.criterion_done", { who, text: text("text") });
      case "criterion_undone":
        return t("event.criterion_undone", { who, text: text("text") });
      case "delegated":
        return t("event.delegated", { who, to: actors.name({ type: "agent", id: text("id") }) });
      case "undelegated":
        return t("event.undelegated", { who });
      case "delegation":
        return t("event.delegation", { who });
      case "field":
        return t("event.field", { who, name: text("name") });
      case "session_cap":
        return text("value") === ""
          ? t("event.sessionCapCleared", { who })
          : t("event.sessionCap", { who, value: text("value") });
      case "parent":
        return t("event.parent", { who });
      case "unparent":
        return t("event.unparent", { who });
      // A blocker kept to a channel this issue isn't comes without its number.
      case "blocked_by":
        return text("number") === ""
          ? t("event.blocked_by_private", { who })
          : t("event.blocked_by", { who, number: text("number") });
      case "unblocked_by":
        return text("number") === ""
          ? t("event.unblocked_by_private", { who })
          : t("event.unblocked_by", { who, number: text("number") });
      case "criteria":
        return t("event.criteria", { who });
      case "evidence":
        return t("event.evidence", { who, text: text("text") });
      case "criteria_checked":
        return t("event.criteria_checked", { who, passed: text("passed"), total: text("total") });
      case "triage_accepted":
        return t("event.triage_accepted", { who });
      case "triage_dismissed":
        return t("event.triage_dismissed", { who });
      default:
        return t("event.other", { who, text: entry.text });
    }
  };
}
