// Inline-editable cells for ProjectListView: status (scoped strictly to the current project's
// statuses), human assignee (workspace people or private project members), priority (including
// Normal for medium and preserving none), start/due dates with client-side startDate <= dueDate
// validation, and lightweight work tags popover. Locks cleanly to read-only when !canEdit or archived.
import type {
  Issue,
  IssuePatch,
  IssuePriority,
  IssueStage,
  ProjectStatus,
  ProjectTone,
  WorkTag,
} from "@vanr/contract";
import { Button, Input, Popover, PopoverContent, PopoverTrigger, Select, SelectItem } from "@vanr/ui";
import { Check, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, NOBODY, PriorityMark, useColumnName, useOutcome } from "../issues/shared.tsx";
import { MAX_ISSUE_LABELS } from "../issues/TaskTagsPicker.tsx";

export const HUMAN_PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const satisfies readonly IssuePriority[];

const STAGE_TONE: Record<IssueStage, ProjectTone> = {
  todo: "ink",
  in_progress: "cobalt",
  reviewing: "amber",
  done: "moss",
  canceled: "clay",
};

export function statusTone(status: Pick<ProjectStatus, "color" | "stage">): ProjectTone {
  return status.color ?? STAGE_TONE[status.stage];
}

export type AssignablePerson = {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
};

export type PatchIssueFn = (issueId: string, body: IssuePatch) => Promise<unknown>;

function formatShortDate(value: string | null | undefined, locale: string): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const iso = value.slice(0, 10);
  const parsed = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(parsed);
}

/** Inline status selector scoped strictly to the current project's custom statuses. */
export function TaskStatusCell({
  issue,
  statuses,
  canEdit,
  archived,
  onPatch,
}: {
  issue: Issue;
  statuses: readonly ProjectStatus[];
  canEdit: boolean;
  archived: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const [optimisticId, setOptimisticId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const effectiveId = optimisticId ?? issue.columnId;
  const current =
    statuses.find((status) => status.id === effectiveId) ??
    statuses.find((status) => status.stage === issue.status) ??
    statuses[0];

  if (!canEdit || archived || statuses.length === 0 || current === undefined) {
    return (
      <div className="project-list__cell">
        <span className="project-list__readonly">
          {current !== undefined && (
            <span className="project-tone-dot" data-tone={statusTone(current)} aria-hidden="true" />
          )}
          <span>{current !== undefined ? columnName(current) : t(`stage.${issue.status}`)}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="project-list__cell">
      <Select
        size="sm"
        aria-label={t("project.list.statusOf", { number: issue.number })}
        value={current.id}
        disabled={pending}
        onValueChange={(nextId) => {
          if (nextId === current.id || !statuses.some((status) => status.id === nextId)) return;
          setOptimisticId(nextId);
          setPending(true);
          void onPatch(issue.id, { columnId: nextId })
            .catch((error) => {
              outcome.failed(error);
            })
            .finally(() => {
              setOptimisticId(null);
              setPending(false);
            });
        }}
      >
        {statuses.map((status) => (
          <SelectItem key={status.id} value={status.id}>
            {columnName(status)}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** Inline human assignee selector (workspace members, or private project members for private projects). */
export function TaskAssigneeCell({
  issue,
  actors,
  assignablePeople,
  assignablePeopleReady,
  canEdit,
  archived,
  onPatch,
}: {
  issue: Issue;
  actors: Actors;
  assignablePeople: readonly AssignablePerson[];
  assignablePeopleReady: boolean;
  canEdit: boolean;
  archived: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const serverValue = issue.assignee?.type === "person" ? issue.assignee.id : NOBODY;
  const currentValue = optimistic ?? serverValue;

  const displayName = useMemo(() => {
    if (currentValue === NOBODY) return t("nobody");
    const found = assignablePeople.find((person) => person.id === currentValue);
    if (found !== undefined) return found.name;
    return actors.name({ type: "person", id: currentValue });
  }, [actors, assignablePeople, currentValue, t]);

  if (!canEdit || archived) {
    return (
      <div className="project-list__cell">
        <span className="project-list__readonly">{displayName}</span>
      </div>
    );
  }

  const options: readonly AssignablePerson[] =
    currentValue !== NOBODY && !assignablePeople.some((person) => person.id === currentValue)
      ? [{ id: currentValue, name: displayName, handle: "" }, ...assignablePeople]
      : assignablePeople;

  return (
    <div className="project-list__cell">
      <Select
        size="sm"
        aria-label={t("project.list.assigneeOf", { number: issue.number })}
        value={currentValue}
        disabled={pending || !assignablePeopleReady}
        onValueChange={(nextValue) => {
          if (nextValue === currentValue) return;
          setOptimistic(nextValue);
          setPending(true);
          const assignee = nextValue === NOBODY ? null : ({ type: "person", id: nextValue } as const);
          void onPatch(issue.id, { assignee })
            .catch((error) => {
              outcome.failed(error);
            })
            .finally(() => {
              setOptimistic(null);
              setPending(false);
            });
        }}
      >
        <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
        {options.map((person) => (
          <SelectItem key={person.id} value={person.id}>
            {person.name}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** Inline priority selector: Urgent, High, Normal (medium), Low, and No priority (none). */
export function TaskPriorityCell({
  issue,
  canEdit,
  archived,
  onPatch,
}: {
  issue: Issue;
  canEdit: boolean;
  archived: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [optimistic, setOptimistic] = useState<IssuePriority | null>(null);
  const [pending, setPending] = useState(false);

  const current = optimistic ?? issue.priority;

  if (!canEdit || archived) {
    return (
      <div className="project-list__cell">
        <span className="project-list__readonly">
          <PriorityMark priority={current} />
          <span>{t(`priority.${current}`)}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="project-list__cell">
      <Select
        size="sm"
        aria-label={t("project.list.priorityOf", { number: issue.number })}
        value={current}
        disabled={pending}
        onValueChange={(value) => {
          const next = HUMAN_PRIORITIES.find((each) => each === value);
          if (next === undefined || next === current) return;
          setOptimistic(next);
          setPending(true);
          void onPatch(issue.id, { priority: next })
            .catch((error) => {
              outcome.failed(error);
            })
            .finally(() => {
              setOptimistic(null);
              setPending(false);
            });
        }}
      >
        {HUMAN_PRIORITIES.map((priority) => (
          <SelectItem key={priority} value={priority}>
            {t(`priority.${priority}`)}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** Inline start or due date input with client-side startDate <= dueDate validation before sending. */
export function TaskDateCell({
  issue,
  kind,
  canEdit,
  archived,
  onPatch,
}: {
  issue: Issue;
  kind: "startDate" | "dueDate";
  canEdit: boolean;
  archived: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const [optimistic, setOptimistic] = useState<string | null | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);

  const serverRaw = kind === "startDate" ? (issue.startDate ?? null) : issue.dueDate;
  const serverIso = serverRaw === null ? "" : serverRaw.slice(0, 10);
  const currentIso = optimistic !== undefined ? (optimistic ?? "") : serverIso;

  if (!canEdit || archived) {
    const formatted = formatShortDate(serverRaw, locale);
    return (
      <div className="project-list__cell">
        <span className="project-list__readonly">{formatted ?? t("project.list.noDate")}</span>
      </div>
    );
  }

  const label =
    kind === "startDate"
      ? t("project.list.startDateOf", { number: issue.number })
      : t("project.list.dueDateOf", { number: issue.number });

  const handleChange = (rawValue: string) => {
    const nextIso = rawValue.trim() === "" ? null : rawValue.trim();
    const otherStart = kind === "startDate" ? nextIso : issue.startDate ? issue.startDate.slice(0, 10) : null;
    const otherDue = kind === "dueDate" ? nextIso : issue.dueDate ? issue.dueDate.slice(0, 10) : null;

    if (otherStart !== null && otherDue !== null && otherStart > otherDue) {
      setRangeError(t("issue.dateRangeInvalid"));
      return;
    }

    setRangeError(null);
    if ((nextIso ?? "") === serverIso) return;
    setOptimistic(nextIso);
    setPending(true);
    const body: IssuePatch = kind === "startDate" ? { startDate: nextIso } : { dueDate: nextIso };
    void onPatch(issue.id, body)
      .catch((error) => {
        outcome.failed(error);
      })
      .finally(() => {
        setOptimistic(undefined);
        setPending(false);
      });
  };

  return (
    <div className="project-list__cell">
      <Input
        size="sm"
        type="date"
        aria-label={label}
        aria-invalid={rangeError !== null}
        value={currentIso}
        disabled={pending}
        onChange={(event) => handleChange(event.target.value)}
      />
      {rangeError !== null && (
        <span className="project-list__date-error" role="alert">
          {rangeError}
        </span>
      )}
    </div>
  );
}

/** Inline tag chips with a lightweight popover to add/remove workspace or project work tags. */
export function TaskInlineTagsCell({
  issue,
  workTags,
  canEdit,
  archived,
  onPatch,
}: {
  issue: Issue;
  workTags: readonly WorkTag[];
  canEdit: boolean;
  archived: boolean;
  onPatch: PatchIssueFn;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [optimisticLabels, setOptimisticLabels] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);

  const labels = optimisticLabels ?? issue.labels;
  const appliedLower = useMemo(() => new Set(labels.map((label) => label.toLowerCase())), [labels]);

  // Deduplicate global + project tags by lowercase name, preferring project-scoped tag tone.
  const uniqueTags = useMemo(() => {
    const byKey = new Map<string, WorkTag>();
    for (const tag of workTags) {
      const key = tag.name.toLowerCase();
      const existing = byKey.get(key);
      if (existing === undefined || (existing.projectId === null && tag.projectId !== null)) {
        byKey.set(key, tag);
      }
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [workTags]);

  const toneByLower = useMemo(() => {
    const map = new Map<string, ProjectTone>();
    for (const tag of uniqueTags) map.set(tag.name.toLowerCase(), tag.color);
    return map;
  }, [uniqueTags]);

  const filteredTags = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (needle === "") return uniqueTags;
    return uniqueTags.filter((tag) => tag.name.toLowerCase().includes(needle));
  }, [search, uniqueTags]);

  const editable = canEdit && !archived;
  const atLimit = labels.length >= MAX_ISSUE_LABELS;

  const commitLabels = (nextLabels: string[]) => {
    setOptimisticLabels(nextLabels);
    setPending(true);
    void onPatch(issue.id, { labels: nextLabels })
      .catch((error) => {
        outcome.failed(error);
      })
      .finally(() => {
        setOptimisticLabels(null);
        setPending(false);
      });
  };

  const toggleTag = (tagName: string) => {
    if (!editable || pending) return;
    const lower = tagName.toLowerCase();
    if (appliedLower.has(lower)) {
      commitLabels(labels.filter((each) => each.toLowerCase() !== lower));
    } else {
      if (atLimit) return;
      commitLabels([...labels, tagName]);
    }
  };

  const removeTag = (label: string) => {
    if (!editable || pending) return;
    commitLabels(labels.filter((each) => each !== label));
  };

  return (
    <div className="project-list__cell">
      <div className="project-list__tags">
        {labels.map((label) => {
          const tone = toneByLower.get(label.toLowerCase()) ?? "ink";
          return (
            <span key={label} className="work-tag-chip" data-tone={tone}>
              <span>{label}</span>
              {editable && (
                <button
                  type="button"
                  className="work-tag-chip__remove"
                  aria-label={t("tags.removeFromTask", { name: label })}
                  disabled={pending}
                  onClick={() => removeTag(label)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </span>
          );
        })}
        {editable ? (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button
                size="sm"
                variant="quiet"
                icon={<Plus size={12} />}
                aria-label={t("project.list.tagsOf", { number: issue.number })}
                disabled={pending}
              />
            </PopoverTrigger>
            <PopoverContent align="end" aria-label={t("tags.panel")} className="work-tags__popover">
              <div className="work-tags__panel">
                <Input
                  size="sm"
                  aria-label={t("tags.search")}
                  placeholder={t("tags.searchPlaceholder")}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
                {filteredTags.length === 0 ? (
                  <p className="work-tags__quiet">{t("tags.noneMatch")}</p>
                ) : (
                  <ul className="work-tags__list" aria-label={t("tags.panel")}>
                    {filteredTags.map((tag) => {
                      const active = appliedLower.has(tag.name.toLowerCase());
                      return (
                        <li key={tag.id} className="work-tags__option">
                          <button
                            type="button"
                            className="work-tags__toggle"
                            aria-pressed={active}
                            aria-label={t("tags.toggle", { name: tag.name })}
                            disabled={pending || (!active && atLimit)}
                            onClick={() => toggleTag(tag.name)}
                          >
                            <span className="work-tag-chip" data-tone={tag.color}>
                              {tag.name}
                            </span>
                            {active && <Check size={14} aria-hidden="true" className="work-tags__check" />}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </PopoverContent>
          </Popover>
        ) : (
          labels.length === 0 && <span className="project-list__readonly">{t("project.list.noDate")}</span>
        )}
      </div>
    </div>
  );
}
