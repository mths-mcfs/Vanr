// Structured work tags picker for a task: displays colored tag chips using SECTOR_TONES tokens,
// quick filter, toggle tags on the task via updateIssue({ labels }), inline creation with color
// selection, and tag deletion respecting D7 (admins delete workspace tags; managers delete project tags).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssuePatch, ProjectTone, WorkTag } from "@vanr/contract";
import { Button, Callout, Input, Popover, PopoverContent, PopoverTrigger, SECTOR_TONES } from "@vanr/ui";
import { Check, Plus, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { useConfigures, useOutcome } from "./shared.tsx";

const TAG_NAME_MAX = 40;

export function TaskTagsPicker({
  workspaceId,
  issue,
  projectId,
  canEdit,
  canManageProject,
  busy,
  onPatch,
}: {
  workspaceId: string;
  issue: Issue;
  projectId: string | null;
  canEdit: boolean;
  canManageProject: boolean;
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const isAdmin = useConfigures(workspaceId);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [color, setColor] = useState<ProjectTone>("cobalt");
  const [actionError, setActionError] = useState<unknown>(null);

  const tagsQuery = useApiQuery("listWorkTags", {
    workspaceId,
    ...(projectId !== null && { query: { projectId } }),
  });
  useInvalidateOn("work_tag.list_updated", { method: "listWorkTags", args: { workspaceId } });

  const invalidates = () => [{ method: "listWorkTags" as const, args: { workspaceId } }];
  const onError = (error: unknown) => {
    setActionError(error);
    outcome.failed(error);
  };

  const createTag = useApiMutation("createWorkTag", { invalidates, onError });
  const deleteTag = useApiMutation("deleteWorkTag", { invalidates, onError });

  const tags = tagsQuery.data ?? [];

  // Prefer a project-scoped tag's color over a workspace tag of the same name.
  const toneByLabel = useMemo(() => {
    const map = new Map<string, ProjectTone>();
    for (const tag of tags) {
      if (tag.projectId === null) map.set(tag.name.toLowerCase(), tag.color);
    }
    for (const tag of tags) {
      if (tag.projectId !== null) map.set(tag.name.toLowerCase(), tag.color);
    }
    return map;
  }, [tags]);

  const appliedLower = useMemo(
    () => new Set(issue.labels.map((label) => label.toLowerCase())),
    [issue.labels],
  );

  const trimmedSearch = search.trim();
  const filtered = useMemo(() => {
    const needle = trimmedSearch.toLowerCase();
    if (needle === "") return tags;
    return tags.filter((tag) => tag.name.toLowerCase().includes(needle));
  }, [tags, trimmedSearch]);

  const exactExists =
    trimmedSearch !== "" &&
    tags.some(
      (tag) =>
        tag.name.toLowerCase() === trimmedSearch.toLowerCase() &&
        (projectId === null ? tag.projectId === null : tag.projectId === projectId || tag.projectId === null),
    );

  const toggleLabel = (name: string) => {
    if (!canEdit || busy) return;
    const lower = name.toLowerCase();
    const exists = issue.labels.some((each) => each.toLowerCase() === lower);
    const next = exists
      ? issue.labels.filter((each) => each.toLowerCase() !== lower)
      : [...issue.labels, name];
    onPatch({ labels: next });
  };

  const removeLabel = (label: string) => {
    if (!canEdit || busy) return;
    onPatch({ labels: issue.labels.filter((each) => each !== label) });
  };

  const canDeleteTag = (tag: WorkTag) => (tag.projectId === null ? isAdmin : canManageProject);

  const handleCreate = () => {
    if (!canEdit || trimmedSearch === "" || trimmedSearch.length > TAG_NAME_MAX || createTag.isPending)
      return;
    setActionError(null);
    createTag.mutate(
      {
        workspaceId,
        body: {
          name: trimmedSearch,
          color,
          ...(projectId !== null && { projectId }),
        },
      },
      {
        onSuccess: (created) => {
          setSearch("");
          if (!appliedLower.has(created.name.toLowerCase())) {
            onPatch({ labels: [...issue.labels, created.name] });
          }
        },
      },
    );
  };

  return (
    <div className="work-tags">
      <div className="work-tags__chips">
        {issue.labels.length === 0 ? (
          <span className="work-tags__empty">{t("tags.empty")}</span>
        ) : (
          issue.labels.map((label) => {
            const tone = toneByLabel.get(label.toLowerCase()) ?? "ink";
            return (
              <span key={label} className="work-tag-chip" data-tone={tone}>
                <span>{label}</span>
                {canEdit && (
                  <button
                    type="button"
                    className="work-tag-chip__remove"
                    aria-label={t("tags.removeFromTask", { name: label })}
                    disabled={busy}
                    onClick={() => removeLabel(label)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </span>
            );
          })
        )}

        {canEdit && (
          <Popover
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              if (next) setActionError(null);
            }}
          >
            <PopoverTrigger asChild>
              <Button
                size="sm"
                variant="quiet"
                icon={<Plus size={14} />}
                aria-label={t("tags.manage")}
                disabled={busy}
              />
            </PopoverTrigger>
            <PopoverContent aria-label={t("tags.panel")} align="end" className="work-tags__popover">
              <div className="work-tags__panel">
                <Input
                  size="sm"
                  aria-label={t("tags.search")}
                  placeholder={t("tags.searchPlaceholder")}
                  value={search}
                  maxLength={TAG_NAME_MAX}
                  onChange={(event) => {
                    setActionError(null);
                    setSearch(event.target.value);
                  }}
                />

                {actionError !== null && (
                  <Callout tone="danger" role="alert">
                    {describe(actionError)}
                  </Callout>
                )}

                {tagsQuery.isPending ? (
                  <PartLoading />
                ) : tagsQuery.isError && tagsQuery.data === undefined ? (
                  <PartError
                    title={t("tags.failed")}
                    error={tagsQuery.error}
                    onRetry={() => void tagsQuery.refetch()}
                  />
                ) : filtered.length === 0 ? (
                  <p className="work-tags__quiet">{t("tags.noneMatch")}</p>
                ) : (
                  <ul className="work-tags__list" aria-label={t("tags.panel")}>
                    {filtered.map((tag) => {
                      const active = appliedLower.has(tag.name.toLowerCase());
                      return (
                        <li key={tag.id} className="work-tags__option">
                          <button
                            type="button"
                            className="work-tags__toggle"
                            aria-pressed={active}
                            aria-label={t("tags.toggle", { name: tag.name })}
                            disabled={busy}
                            onClick={() => toggleLabel(tag.name)}
                          >
                            <span className="work-tag-chip" data-tone={tag.color}>
                              {tag.name}
                            </span>
                            {active && <Check size={14} aria-hidden="true" className="work-tags__check" />}
                          </button>
                          {canDeleteTag(tag) && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<Trash2 size={14} />}
                              aria-label={t("tags.delete", { name: tag.name })}
                              loading={deleteTag.isPending && deleteTag.variables?.tagId === tag.id}
                              onClick={() => {
                                setActionError(null);
                                deleteTag.mutate({ workspaceId, tagId: tag.id });
                              }}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {trimmedSearch !== "" && !exactExists && (
                  <form
                    className="work-tags__create"
                    onSubmit={(event) => {
                      event.preventDefault();
                      handleCreate();
                    }}
                  >
                    <fieldset className="project-tone-picker" aria-label={t("tags.color")}>
                      {SECTOR_TONES.map((tone) => (
                        <button
                          key={tone}
                          type="button"
                          className="project-tone-swatch"
                          data-tone={tone}
                          aria-label={t(`project.tone.${tone}`)}
                          aria-pressed={color === tone}
                          disabled={createTag.isPending}
                          onClick={() => setColor(tone)}
                        >
                          <span className="project-tone-dot" data-tone={tone} aria-hidden="true" />
                        </button>
                      ))}
                    </fieldset>
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      loading={createTag.isPending}
                      disabled={trimmedSearch === "" || trimmedSearch.length > TAG_NAME_MAX}
                    >
                      {t("tags.create", { name: trimmedSearch })}
                    </Button>
                  </form>
                )}
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>
    </div>
  );
}
