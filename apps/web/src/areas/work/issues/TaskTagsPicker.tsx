// Structured work tags picker for a task: displays colored tag chips using SECTOR_TONES tokens,
// quick filter, toggle tags on the task via serialized updateIssue({ labels }) mutations reading
// live task state, inline creation with color selection, 20-label limit enforcement, strict scope
// filtering (workspace tags vs current project tags), and tag deletion respecting D7.
import { useQueryClient } from "@tanstack/react-query";
import { queryKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Issue, ProjectTone, WorkTag } from "@vanr/contract";
import {
  Button,
  Callout,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SECTOR_TONES,
} from "@vanr/ui";
import { Check, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { useConfigures, useOutcome } from "./shared.tsx";

const TAG_NAME_MAX = 40;
export const MAX_ISSUE_LABELS = 20;

type GroupedTag = {
  key: string;
  display: WorkTag;
  projectTag: WorkTag | null;
  workspaceTag: WorkTag | null;
};

export function TaskTagsPicker({
  workspaceId,
  issue,
  projectId,
  canEdit,
  canManageProject,
  busy,
  onPatchLabels,
}: {
  workspaceId: string;
  issue: Issue;
  projectId: string | null;
  canEdit: boolean;
  canManageProject: boolean;
  busy: boolean;
  onPatchLabels: (labels: string[]) => Promise<Issue>;
}) {
  const t = useMessages("work");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const isAdmin = useConfigures(workspaceId);
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [color, setColor] = useState<ProjectTone>("cobalt");
  const [actionError, setActionError] = useState<unknown>(null);

  // S3: serialize label mutations on a single queue and verify the task/project didn't change mid-flight.
  const patchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const latestScopeRef = useRef({ issueId: issue.id, projectId });
  latestScopeRef.current = { issueId: issue.id, projectId };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  // S2: strictly filter tags to workspace-global plus the task's own project before computing colors,
  // options, duplicates, or delete actions. Projectless tasks never see project-scoped tags.
  const scopedTags = useMemo(
    () =>
      (tagsQuery.data ?? []).filter(
        (tag) => tag.projectId === null || (projectId !== null && tag.projectId === projectId),
      ),
    [projectId, tagsQuery.data],
  );

  // S2: deduplicate global + project tag name collisions into one association option (since
  // IssuePatch.labels is a string list) while preserving both scopes for explicit deletion.
  const groupedTags = useMemo(() => {
    const byKey = new Map<string, GroupedTag>();
    for (const tag of scopedTags) {
      const key = tag.name.toLowerCase();
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, {
          key,
          display: tag,
          projectTag: tag.projectId !== null ? tag : null,
          workspaceTag: tag.projectId === null ? tag : null,
        });
      } else if (tag.projectId !== null) {
        existing.projectTag = tag;
        existing.display = tag;
      } else {
        existing.workspaceTag = tag;
      }
    }
    return [...byKey.values()];
  }, [scopedTags]);

  // Prefer a project-scoped tag's color over a workspace tag of the same name.
  const toneByLabel = useMemo(() => {
    const map = new Map<string, ProjectTone>();
    for (const group of groupedTags) {
      map.set(group.key, group.display.color);
    }
    return map;
  }, [groupedTags]);

  const appliedLower = useMemo(
    () => new Set(issue.labels.map((label) => label.toLowerCase())),
    [issue.labels],
  );
  const atLimit = issue.labels.length >= MAX_ISSUE_LABELS;

  const trimmedSearch = search.trim();
  const filtered = useMemo(() => {
    const needle = trimmedSearch.toLowerCase();
    if (needle === "") return groupedTags;
    return groupedTags.filter((group) => group.display.name.toLowerCase().includes(needle));
  }, [groupedTags, trimmedSearch]);

  const exactExists =
    trimmedSearch !== "" && groupedTags.some((group) => group.key === trimmedSearch.toLowerCase());

  const enqueueLabelUpdate = (
    origin: { issueId: string; issueNumber: number; projectId: string | null },
    transform: (currentLabels: readonly string[]) => string[] | null,
  ) => {
    patchQueueRef.current = patchQueueRef.current.then(async () => {
      if (
        !mountedRef.current ||
        latestScopeRef.current.issueId !== origin.issueId ||
        latestScopeRef.current.projectId !== origin.projectId
      ) {
        return;
      }
      let fresh: Issue;
      try {
        fresh = await client.api.getIssueBySeq({ workspaceId, issueSeq: String(origin.issueNumber) });
      } catch (error) {
        if (mountedRef.current) {
          setActionError(error);
          outcome.failed(error);
        }
        return;
      }
      if (
        !mountedRef.current ||
        fresh.id !== origin.issueId ||
        (fresh.projectId ?? null) !== origin.projectId ||
        latestScopeRef.current.issueId !== origin.issueId ||
        latestScopeRef.current.projectId !== origin.projectId
      ) {
        return;
      }
      queryClient.setQueryData(
        queryKey(client, "getIssueBySeq", { workspaceId, issueSeq: String(origin.issueNumber) }),
        fresh,
      );
      const next = transform(fresh.labels);
      if (next === null) return;
      try {
        await onPatchLabels(next);
      } catch (error) {
        if (mountedRef.current) setActionError(error);
      }
    });
  };

  const toggleLabel = (name: string) => {
    if (!canEdit || busy) return;
    const lower = name.toLowerCase();
    // S3: capture explicit add/remove intent at click time so concurrent remote edits never invert it.
    const intent: "add" | "remove" = appliedLower.has(lower) ? "remove" : "add";
    if (intent === "add" && atLimit) return;
    setActionError(null);
    enqueueLabelUpdate({ issueId: issue.id, issueNumber: issue.number, projectId }, (currentLabels) => {
      const exists = currentLabels.some((each) => each.toLowerCase() === lower);
      if (intent === "remove") {
        if (!exists) return null;
        return currentLabels.filter((each) => each.toLowerCase() !== lower);
      }
      if (exists || currentLabels.length >= MAX_ISSUE_LABELS) return null;
      return [...currentLabels, name];
    });
  };

  const removeLabel = (label: string) => {
    if (!canEdit || busy) return;
    setActionError(null);
    enqueueLabelUpdate({ issueId: issue.id, issueNumber: issue.number, projectId }, (currentLabels) => {
      const next = currentLabels.filter((each) => each !== label);
      return next.length === currentLabels.length ? null : next;
    });
  };

  const canDeleteTag = (tag: WorkTag) => (tag.projectId === null ? isAdmin : canManageProject);

  const handleCreate = () => {
    if (
      !canEdit ||
      atLimit ||
      trimmedSearch === "" ||
      trimmedSearch.length > TAG_NAME_MAX ||
      createTag.isPending
    ) {
      return;
    }
    const origin = { issueId: issue.id, issueNumber: issue.number, projectId };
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
          const lower = created.name.toLowerCase();
          enqueueLabelUpdate(origin, (currentLabels) => {
            if (currentLabels.some((each) => each.toLowerCase() === lower)) return null;
            if (currentLabels.length >= MAX_ISSUE_LABELS) return null;
            return [...currentLabels, created.name];
          });
        },
      },
    );
  };

  const renderDeleteButton = (tag: WorkTag, label: string) => (
    <Button
      key={tag.id}
      size="sm"
      variant="ghost"
      icon={<Trash2 size={14} />}
      aria-label={label}
      loading={deleteTag.isPending && deleteTag.variables?.tagId === tag.id}
      onClick={() => {
        setActionError(null);
        deleteTag.mutate({ workspaceId, tagId: tag.id });
      }}
    />
  );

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

                {atLimit && (
                  <Callout tone="warning" role="status">
                    {t("tags.limitReached", { max: MAX_ISSUE_LABELS })}
                  </Callout>
                )}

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
                    {filtered.map((group) => {
                      const active = appliedLower.has(group.key);
                      const bothScopes = group.projectTag !== null && group.workspaceTag !== null;
                      const projectTagDeletable =
                        group.projectTag !== null && canDeleteTag(group.projectTag) ? group.projectTag : null;
                      const workspaceTagDeletable =
                        group.workspaceTag !== null && canDeleteTag(group.workspaceTag)
                          ? group.workspaceTag
                          : null;
                      const deletingGroup =
                        deleteTag.isPending &&
                        (deleteTag.variables?.tagId === projectTagDeletable?.id ||
                          deleteTag.variables?.tagId === workspaceTagDeletable?.id);
                      return (
                        <li key={group.key} className="work-tags__option">
                          <button
                            type="button"
                            className="work-tags__toggle"
                            aria-pressed={active}
                            aria-label={t("tags.toggle", { name: group.display.name })}
                            disabled={busy || (!active && atLimit)}
                            onClick={() => toggleLabel(group.display.name)}
                          >
                            <span className="work-tag-chip" data-tone={group.display.color}>
                              {group.display.name}
                            </span>
                            {active && <Check size={14} aria-hidden="true" className="work-tags__check" />}
                          </button>
                          {bothScopes
                            ? (projectTagDeletable !== null || workspaceTagDeletable !== null) && (
                                <Menu modal={false}>
                                  <MenuTrigger asChild>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      icon={<Trash2 size={14} />}
                                      aria-label={t("tags.delete", { name: group.display.name })}
                                      loading={deletingGroup}
                                    />
                                  </MenuTrigger>
                                  <MenuContent align="end">
                                    {projectTagDeletable !== null && (
                                      <MenuItem
                                        icon={<Trash2 size={14} />}
                                        tone="danger"
                                        onSelect={() => {
                                          setActionError(null);
                                          deleteTag.mutate({ workspaceId, tagId: projectTagDeletable.id });
                                        }}
                                      >
                                        {t("tags.deleteProject", { name: projectTagDeletable.name })}
                                      </MenuItem>
                                    )}
                                    {workspaceTagDeletable !== null && (
                                      <MenuItem
                                        icon={<Trash2 size={14} />}
                                        tone="danger"
                                        onSelect={() => {
                                          setActionError(null);
                                          deleteTag.mutate({ workspaceId, tagId: workspaceTagDeletable.id });
                                        }}
                                      >
                                        {t("tags.deleteWorkspace", { name: workspaceTagDeletable.name })}
                                      </MenuItem>
                                    )}
                                  </MenuContent>
                                </Menu>
                              )
                            : canDeleteTag(group.display) &&
                              renderDeleteButton(
                                group.display,
                                t("tags.delete", { name: group.display.name }),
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
                          disabled={createTag.isPending || atLimit}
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
                      disabled={atLimit || trimmedSearch === "" || trimmedSearch.length > TAG_NAME_MAX}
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
