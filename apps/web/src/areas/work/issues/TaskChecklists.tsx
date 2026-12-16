// Named human checklists on a task: multiple checklists with progress bar, inline rename/delete,
// quick-add items on Enter, inline item title edit, per-item human assignee and due date,
// drafts persisted per (issueId, checklistId, itemId) across task switches and remote updates,
// unmount-safe draft cleanup on mutation success, and clear 403/error handling that keeps inline
// editors open with the user's draft on failure.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueChecklist, IssueChecklistItem } from "@vanr/contract";
import { Button, Callout, Checkbox, Group, Input, Meter, Row, Select, SelectItem } from "@vanr/ui";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../../app/context.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import type { DraftStore } from "../../../session/drafts.ts";
import { PartError, PartLoading } from "../parts.tsx";
import { type Actors, NOBODY, Part, useOutcome } from "./shared.tsx";

const CHECKLIST_TITLE_MAX = 200;
const ITEM_TITLE_MAX = 300;

const newListDraftKey = (issueId: string) => `work.checklist.new.${issueId}`;
const renameListDraftKey = (issueId: string, checklistId: string) =>
  `work.checklist.rename.${issueId}.${checklistId}`;
const newItemDraftKey = (issueId: string, checklistId: string) =>
  `work.checklist.newItem.${issueId}.${checklistId}`;
const itemTitleDraftKey = (issueId: string, checklistId: string, itemId: string) =>
  `work.checklist.itemTitle.${issueId}.${checklistId}.${itemId}`;
const itemDueDraftKey = (issueId: string, checklistId: string, itemId: string) =>
  `work.checklist.itemDue.${issueId}.${checklistId}.${itemId}`;

const checklistDraftListeners = new Set<() => void>();
function notifyChecklistDrafts() {
  for (const listener of checklistDraftListeners) listener();
}

const pendingDraftMutations = new WeakMap<DraftStore, Map<string, number>>();
function getPendingMap(drafts: DraftStore): Map<string, number> {
  let map = pendingDraftMutations.get(drafts);
  if (map === undefined) {
    map = new Map();
    pendingDraftMutations.set(drafts, map);
  }
  return map;
}
function adjustDraftPending(drafts: DraftStore, key: string, delta: 1 | -1) {
  const map = getPendingMap(drafts);
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
  notifyChecklistDrafts();
}
function isDraftPending(drafts: DraftStore, key: string): boolean {
  return (pendingDraftMutations.get(drafts)?.get(key) ?? 0) > 0;
}

function useDraftPending(key: string): boolean {
  const { drafts } = useRuntime();
  const [pending, setPending] = useState<boolean>(() => isDraftPending(drafts, key));
  const [trackedKey, setTrackedKey] = useState(key);
  if (trackedKey !== key) {
    setTrackedKey(key);
    setPending(isDraftPending(drafts, key));
  }
  useEffect(() => {
    const sync = () => setPending(isDraftPending(drafts, key));
    checklistDraftListeners.add(sync);
    sync();
    return () => {
      checklistDraftListeners.delete(sync);
    };
  }, [drafts, key]);
  return pending;
}

function readOptionalDraft(drafts: DraftStore, key: string): string | undefined {
  const raw = drafts.read(key);
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * S6: removes a draft key on mutation success even if the component unmounted mid-flight,
 * and ONLY if the stored draft still matches what was submitted (preserving newer local edits).
 */
function clearDraftIfMatches(drafts: DraftStore, key: string, matches: (current: string) => boolean) {
  const current = readOptionalDraft(drafts, key);
  if (current === undefined || !matches(current)) return;
  drafts.remove(key);
  notifyChecklistDrafts();
}

/**
 * Optional string draft stored in the user-scoped draft store so edits survive task switches
 * (A -> B -> A) and remote `issue.updated` refreshes. `undefined` means untouched (sync live
 * server values); any string (including `""`) represents an active local edit.
 */
function useOptionalDraft(
  key: string,
): [draft: string | undefined, setDraft: (value: string) => void, clearDraft: () => void] {
  const { drafts } = useRuntime();
  const [value, setValue] = useState<string | undefined>(() => readOptionalDraft(drafts, key));
  const [trackedKey, setTrackedKey] = useState(key);
  if (trackedKey !== key) {
    setTrackedKey(key);
    setValue(readOptionalDraft(drafts, key));
  }

  useEffect(() => {
    const sync = () => setValue(readOptionalDraft(drafts, key));
    checklistDraftListeners.add(sync);
    sync();
    return () => {
      checklistDraftListeners.delete(sync);
    };
  }, [drafts, key]);

  const setDraft = useCallback(
    (next: string) => {
      drafts.write(key, JSON.stringify(next));
      setValue(next);
      notifyChecklistDrafts();
    },
    [drafts, key],
  );
  const clearDraft = useCallback(() => {
    drafts.remove(key);
    setValue(undefined);
    notifyChecklistDrafts();
  }, [drafts, key]);

  return [value, setDraft, clearDraft];
}

export function TaskChecklists({
  workspaceId,
  issue,
  actors,
  canEdit,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
  canEdit: boolean;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const { drafts } = useRuntime();
  const newListKey = newListDraftKey(issue.id);
  const [newListDraft, setNewListDraft, clearNewListDraft] = useOptionalDraft(newListKey);
  const newListInFlight = useDraftPending(newListKey);
  const addingList = newListDraft !== undefined;
  const newListTitle = newListDraft ?? "";
  const [actionError, setActionError] = useState<unknown>(null);
  const [errorIssueId, setErrorIssueId] = useState(issue.id);
  if (errorIssueId !== issue.id) {
    setErrorIssueId(issue.id);
    setActionError(null);
  }

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track simultaneous in-flight item mutations per (checklistId, itemId) without cross-item blocking.
  const pendingCountsRef = useRef(new Map<string, number>());
  const [pendingItemKeys, setPendingItemKeys] = useState<ReadonlySet<string>>(() => new Set());
  const adjustPendingItem = useCallback((key: string, delta: 1 | -1) => {
    const nextCount = (pendingCountsRef.current.get(key) ?? 0) + delta;
    if (nextCount <= 0) pendingCountsRef.current.delete(key);
    else pendingCountsRef.current.set(key, nextCount);
    if (mountedRef.current) {
      setPendingItemKeys(new Set(pendingCountsRef.current.keys()));
    }
  }, []);

  const query = useApiQuery("listIssueChecklists", { workspaceId, issueId: issue.id });
  useInvalidateOn("issue.updated", {
    method: "listIssueChecklists",
    args: { workspaceId, issueId: issue.id },
  });

  const invalidates = (args: { workspaceId: string; issueId: string }) => [
    {
      method: "listIssueChecklists" as const,
      args: { workspaceId: args.workspaceId, issueId: args.issueId },
    },
  ];
  const onError = (error: unknown) => {
    if (mountedRef.current) setActionError(error);
    outcome.failed(error);
  };

  // S6: clean up drafts in hook-level onSuccess so mutations finishing after unmount (A -> B) still
  // clear their own draft key when unchanged, and simultaneous multi-item saves clean up independently.
  const createList = useApiMutation("createIssueChecklist", {
    invalidates,
    onMutate: (args) => {
      adjustDraftPending(drafts, newListDraftKey(args.issueId), 1);
    },
    onSuccess: (_created, args) => {
      clearDraftIfMatches(drafts, newListDraftKey(args.issueId), (cur) => cur.trim() === args.body.title);
    },
    onSettled: (_data, _error, args) => {
      adjustDraftPending(drafts, newListDraftKey(args.issueId), -1);
    },
    onError,
  });
  const updateList = useApiMutation("updateIssueChecklist", {
    invalidates,
    onSuccess: (_updated, args) => {
      if (args.body.title !== undefined) {
        clearDraftIfMatches(
          drafts,
          renameListDraftKey(args.issueId, args.checklistId),
          (cur) => cur.trim() === args.body.title,
        );
      }
    },
    onError,
  });
  const deleteList = useApiMutation("deleteIssueChecklist", { invalidates, onError });
  const createItem = useApiMutation("createIssueChecklistItem", {
    invalidates,
    onMutate: (args) => {
      adjustDraftPending(drafts, newItemDraftKey(args.issueId, args.checklistId), 1);
    },
    onSuccess: (_created, args) => {
      clearDraftIfMatches(
        drafts,
        newItemDraftKey(args.issueId, args.checklistId),
        (cur) => cur.trim() === args.body.title,
      );
    },
    onSettled: (_data, _error, args) => {
      adjustDraftPending(drafts, newItemDraftKey(args.issueId, args.checklistId), -1);
    },
    onError,
  });
  const updateItem = useApiMutation("updateIssueChecklistItem", {
    invalidates,
    onMutate: (args) => {
      adjustPendingItem(`${args.checklistId}:${args.itemId}`, 1);
    },
    onSuccess: (_updated, args) => {
      if (args.body.title !== undefined) {
        clearDraftIfMatches(
          drafts,
          itemTitleDraftKey(args.issueId, args.checklistId, args.itemId),
          (cur) => cur.trim() === args.body.title,
        );
      }
      if (args.body.dueDate !== undefined) {
        const submitted = args.body.dueDate ?? "";
        clearDraftIfMatches(
          drafts,
          itemDueDraftKey(args.issueId, args.checklistId, args.itemId),
          (cur) => cur === submitted,
        );
      }
    },
    onSettled: (_data, _error, args) => {
      adjustPendingItem(`${args.checklistId}:${args.itemId}`, -1);
    },
    onError,
  });
  const deleteItem = useApiMutation("deleteIssueChecklistItem", {
    invalidates,
    onMutate: (args) => {
      adjustPendingItem(`${args.checklistId}:${args.itemId}`, 1);
    },
    onSettled: (_data, _error, args) => {
      adjustPendingItem(`${args.checklistId}:${args.itemId}`, -1);
    },
    onError,
  });

  const checklists = query.data ?? [];

  const creatingList = createList.isPending || newListInFlight;

  const submitNewList = () => {
    const title = newListTitle.trim();
    if (title === "" || creatingList || isDraftPending(drafts, newListKey) || !canEdit) return;
    setActionError(null);
    createList.mutate({ workspaceId, issueId: issue.id, body: { title } });
  };

  return (
    <Part label={t("checklists.title")}>
      {query.isPending ? (
        <PartLoading />
      ) : query.isError && query.data === undefined ? (
        <PartError title={t("checklists.failed")} error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="work-checklists">
          {actionError !== null && (
            <Callout tone="danger" role="alert">
              {describe(actionError)}
            </Callout>
          )}
          {checklists.length === 0 && (!canEdit || !addingList) && (
            <Group>
              <Row kind="property" className="work-issue__quiet" title={t("checklists.empty")} />
            </Group>
          )}
          {checklists.map((checklist) => (
            <ChecklistCard
              key={checklist.id}
              issueId={issue.id}
              checklist={checklist}
              actors={actors}
              canEdit={canEdit}
              renaming={updateList.isPending && updateList.variables?.checklistId === checklist.id}
              deleting={deleteList.isPending && deleteList.variables?.checklistId === checklist.id}
              addingItem={createItem.isPending && createItem.variables?.checklistId === checklist.id}
              pendingItemKeys={pendingItemKeys}
              onRename={(title) => {
                setActionError(null);
                updateList.mutate({
                  workspaceId,
                  issueId: issue.id,
                  checklistId: checklist.id,
                  body: { title },
                });
              }}
              onDelete={() => {
                setActionError(null);
                deleteList.mutate({ workspaceId, issueId: issue.id, checklistId: checklist.id });
              }}
              onAddItem={(title) => {
                setActionError(null);
                createItem.mutate({
                  workspaceId,
                  issueId: issue.id,
                  checklistId: checklist.id,
                  body: { title },
                });
              }}
              onUpdateItem={(itemId, body) => {
                setActionError(null);
                updateItem.mutate({
                  workspaceId,
                  issueId: issue.id,
                  checklistId: checklist.id,
                  itemId,
                  body,
                });
              }}
              onDeleteItem={(itemId) => {
                setActionError(null);
                deleteItem.mutate({
                  workspaceId,
                  issueId: issue.id,
                  checklistId: checklist.id,
                  itemId,
                });
              }}
            />
          ))}
          {canEdit &&
            (addingList ? (
              <Group>
                <form
                  className="work-checklists__create"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitNewList();
                  }}
                >
                  <Input
                    size="sm"
                    aria-label={t("checklists.newTitle")}
                    placeholder={t("checklists.newPlaceholder")}
                    value={newListTitle}
                    maxLength={CHECKLIST_TITLE_MAX}
                    disabled={creatingList}
                    autoFocus
                    onChange={(event) => setNewListDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && !creatingList) {
                        clearNewListDraft();
                      }
                    }}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={newListTitle.trim() === "" || creatingList}
                    loading={creatingList}
                  >
                    {t("form.add")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="quiet"
                    disabled={creatingList}
                    onClick={clearNewListDraft}
                  >
                    {common("action.cancel")}
                  </Button>
                </form>
              </Group>
            ) : (
              <div className="work-checklists__footer">
                <Button
                  size="sm"
                  variant="quiet"
                  icon={<Plus size={14} />}
                  onClick={() => {
                    setActionError(null);
                    setNewListDraft("");
                  }}
                >
                  {t("checklists.add")}
                </Button>
              </div>
            ))}
        </div>
      )}
    </Part>
  );
}

function ChecklistCard({
  issueId,
  checklist,
  actors,
  canEdit,
  renaming,
  deleting,
  addingItem,
  pendingItemKeys,
  onRename,
  onDelete,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
}: {
  issueId: string;
  checklist: IssueChecklist;
  actors: Actors;
  canEdit: boolean;
  renaming: boolean;
  deleting: boolean;
  addingItem: boolean;
  pendingItemKeys: ReadonlySet<string>;
  onRename: (title: string) => void;
  onDelete: () => void;
  onAddItem: (title: string) => void;
  onUpdateItem: (
    itemId: string,
    body: { title?: string; done?: boolean; assigneeId?: string | null; dueDate?: string | null },
  ) => void;
  onDeleteItem: (itemId: string) => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [titleDraft, setTitleDraft, clearTitleDraft] = useOptionalDraft(
    renameListDraftKey(issueId, checklist.id),
  );
  const newItemKey = newItemDraftKey(issueId, checklist.id);
  const [newItemDraft, setNewItemDraft, clearNewItemDraft] = useOptionalDraft(newItemKey);
  const newItemInFlight = useDraftPending(newItemKey);
  const itemAdding = addingItem || newItemInFlight;
  const editingTitle = titleDraft !== undefined && canEdit;
  const newItem = newItemDraft ?? "";

  const total = checklist.items.length;
  const done = checklist.items.filter((item) => item.done).length;
  const progressText = t("checklists.progress", { done, total });

  const saveTitle = () => {
    if (!canEdit || renaming || titleDraft === undefined) return;
    const trimmed = titleDraft.trim();
    if (trimmed === "" || trimmed === checklist.title) {
      clearTitleDraft();
      return;
    }
    // S6: close the inline rename editor only after the mutation succeeds or the user cancels.
    onRename(trimmed);
  };

  return (
    <Group className="work-checklists__card">
      <div className="work-checklists__head">
        {editingTitle ? (
          <form
            className="work-checklists__rename"
            onSubmit={(event) => {
              event.preventDefault();
              saveTitle();
            }}
          >
            <Input
              size="sm"
              aria-label={t("checklists.newTitle")}
              value={titleDraft}
              maxLength={CHECKLIST_TITLE_MAX}
              disabled={renaming}
              autoFocus
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  clearTitleDraft();
                }
              }}
            />
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon={<Check size={14} />}
              aria-label={t("form.save")}
              disabled={titleDraft.trim() === ""}
              loading={renaming}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              icon={<X size={14} />}
              aria-label={common("action.cancel")}
              disabled={renaming}
              onClick={clearTitleDraft}
            />
          </form>
        ) : (
          <div className="work-checklists__title-row">
            <span className="work-checklists__name">{checklist.title}</span>
            <span className="work-checklists__count" title={progressText}>
              {done}/{total}
            </span>
            {canEdit && (
              <div className="work-checklists__head-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Pencil size={14} />}
                  aria-label={t("checklists.rename", { title: checklist.title })}
                  disabled={renaming || deleting}
                  onClick={() => setTitleDraft(checklist.title)}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Trash2 size={14} />}
                  aria-label={t("checklists.delete", { title: checklist.title })}
                  loading={deleting}
                  disabled={renaming}
                  onClick={onDelete}
                />
              </div>
            )}
          </div>
        )}
        <Meter
          className="work-checklists__meter"
          value={done}
          max={Math.max(total, 1)}
          label={checklist.title}
          valueText={progressText}
        />
      </div>

      {checklist.items.length > 0 && (
        <ul className="work-checklists__items" aria-label={checklist.title}>
          {checklist.items.map((item) => (
            <ChecklistItemRow
              key={item.id}
              issueId={issueId}
              checklistId={checklist.id}
              item={item}
              actors={actors}
              canEdit={canEdit}
              busy={pendingItemKeys.has(`${checklist.id}:${item.id}`)}
              onUpdate={(body) => onUpdateItem(item.id, body)}
              onDelete={() => onDeleteItem(item.id)}
            />
          ))}
        </ul>
      )}

      {canEdit && (
        <form
          className="work-checklists__add-item"
          onSubmit={(event) => {
            event.preventDefault();
            const title = newItem.trim();
            if (title === "" || itemAdding) return;
            onAddItem(title);
          }}
        >
          <Input
            size="sm"
            aria-label={t("checklists.addItemIn", { title: checklist.title })}
            placeholder={t("checklists.addItemPlaceholder")}
            value={newItem}
            maxLength={ITEM_TITLE_MAX}
            disabled={itemAdding}
            onChange={(event) => {
              const next = event.target.value;
              if (next === "") clearNewItemDraft();
              else setNewItemDraft(next);
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant="quiet"
            icon={<Plus size={14} />}
            disabled={newItem.trim() === "" || itemAdding}
            loading={itemAdding}
          >
            {t("form.add")}
          </Button>
        </form>
      )}
    </Group>
  );
}

function ChecklistItemRow({
  issueId,
  checklistId,
  item,
  actors,
  canEdit,
  busy,
  onUpdate,
  onDelete,
}: {
  issueId: string;
  checklistId: string;
  item: IssueChecklistItem;
  actors: Actors;
  canEdit: boolean;
  busy: boolean;
  onUpdate: (body: {
    title?: string;
    done?: boolean;
    assigneeId?: string | null;
    dueDate?: string | null;
  }) => void;
  onDelete: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [titleDraft, setTitleDraft, clearTitleDraft] = useOptionalDraft(
    itemTitleDraftKey(issueId, checklistId, item.id),
  );
  const [dueDraft, setDueDraft, clearDueDraft] = useOptionalDraft(
    itemDueDraftKey(issueId, checklistId, item.id),
  );
  const editing = titleDraft !== undefined && canEdit;
  // S6: untouched dueDate syncs live from server; an active local edit is never overwritten by issue.updated.
  const dueValue = dueDraft !== undefined ? dueDraft : (item.dueDate ?? "");

  const saveTitle = () => {
    if (!canEdit || busy || titleDraft === undefined) return;
    const trimmed = titleDraft.trim();
    if (trimmed === "" || trimmed === item.title) {
      clearTitleDraft();
      return;
    }
    // S6: close the inline item editor only after the mutation succeeds or the user cancels.
    onUpdate({ title: trimmed });
  };

  return (
    <li className={item.done ? "work-checklists__item is-done" : "work-checklists__item"}>
      <div className="work-checklists__item-main">
        {editing ? (
          <form
            className="work-checklists__rename"
            onSubmit={(event) => {
              event.preventDefault();
              saveTitle();
            }}
          >
            <Input
              size="sm"
              aria-label={t("checklists.itemTitle")}
              value={titleDraft}
              maxLength={ITEM_TITLE_MAX}
              disabled={busy}
              autoFocus
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  clearTitleDraft();
                }
              }}
            />
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon={<Check size={14} />}
              aria-label={t("form.save")}
              disabled={titleDraft.trim() === ""}
              loading={busy}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              icon={<X size={14} />}
              aria-label={common("action.cancel")}
              disabled={busy}
              onClick={clearTitleDraft}
            />
          </form>
        ) : (
          <Checkbox
            label={item.title}
            checked={item.done}
            disabled={!canEdit || busy}
            onCheckedChange={(checked) => onUpdate({ done: checked === true })}
          />
        )}
      </div>

      <div className="work-checklists__item-meta">
        <Select
          size="sm"
          className="work-checklists__assignee"
          aria-label={t("checklists.itemAssignee", { title: item.title })}
          value={item.assigneeId ?? NOBODY}
          disabled={!canEdit || busy}
          onValueChange={(value) => onUpdate({ assigneeId: value === NOBODY ? null : value })}
        >
          <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
          {item.assigneeId !== null && !actors.people.some((person) => person.id === item.assigneeId) && (
            <SelectItem value={item.assigneeId}>
              {actors.name({ type: "person", id: item.assigneeId })}
            </SelectItem>
          )}
          {actors.people.map((person) => (
            <SelectItem key={person.id} value={person.id}>
              {person.name}
            </SelectItem>
          ))}
        </Select>

        <Input
          size="sm"
          type="date"
          className="work-checklists__due"
          aria-label={t("checklists.itemDue", { title: item.title })}
          value={dueValue}
          disabled={!canEdit || busy}
          onChange={(event) => setDueDraft(event.target.value)}
          onBlur={() => {
            if (!canEdit || dueDraft === undefined) return;
            const next = dueDraft === "" ? null : dueDraft;
            if (next === item.dueDate) {
              clearDueDraft();
              return;
            }
            onUpdate({ dueDate: next });
          }}
        />

        {canEdit && !editing && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Pencil size={14} />}
            aria-label={t("checklists.editItem", { title: item.title })}
            disabled={busy}
            onClick={() => setTitleDraft(item.title)}
          />
        )}
        {canEdit && (
          <Button
            size="sm"
            variant="ghost"
            icon={<X size={14} />}
            aria-label={t("checklists.deleteItem", { title: item.title })}
            disabled={busy}
            onClick={onDelete}
          />
        )}
      </div>
    </li>
  );
}
