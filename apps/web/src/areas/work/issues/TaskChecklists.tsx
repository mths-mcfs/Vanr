// Named human checklists on a task: multiple checklists with progress bar, inline rename/delete,
// quick-add items on Enter, inline item title edit, per-item human assignee and due date, and
// clear 403/error handling for read-only viewers.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueChecklist, IssueChecklistItem } from "@vanr/contract";
import { Button, Callout, Checkbox, Group, Input, Meter, Row, Select, SelectItem } from "@vanr/ui";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { type Actors, NOBODY, Part, useOutcome } from "./shared.tsx";

const CHECKLIST_TITLE_MAX = 200;
const ITEM_TITLE_MAX = 300;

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
  const [addingList, setAddingList] = useState(false);
  const [newListTitle, setNewListTitle] = useState("");
  const [actionError, setActionError] = useState<unknown>(null);

  const query = useApiQuery("listIssueChecklists", { workspaceId, issueId: issue.id });
  useInvalidateOn("issue.updated", {
    method: "listIssueChecklists",
    args: { workspaceId, issueId: issue.id },
  });

  const invalidates = () => [
    { method: "listIssueChecklists" as const, args: { workspaceId, issueId: issue.id } },
  ];
  const onError = (error: unknown) => {
    setActionError(error);
    outcome.failed(error);
  };

  const createList = useApiMutation("createIssueChecklist", { invalidates, onError });
  const updateList = useApiMutation("updateIssueChecklist", { invalidates, onError });
  const deleteList = useApiMutation("deleteIssueChecklist", { invalidates, onError });
  const createItem = useApiMutation("createIssueChecklistItem", { invalidates, onError });
  const updateItem = useApiMutation("updateIssueChecklistItem", { invalidates, onError });
  const deleteItem = useApiMutation("deleteIssueChecklistItem", { invalidates, onError });

  const checklists = query.data ?? [];

  const submitNewList = () => {
    const title = newListTitle.trim();
    if (title === "" || createList.isPending || !canEdit) return;
    setActionError(null);
    createList.mutate(
      { workspaceId, issueId: issue.id, body: { title } },
      {
        onSuccess: () => {
          setNewListTitle("");
          setAddingList(false);
        },
      },
    );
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
          {checklists.length === 0 && !addingList && (
            <Group>
              <Row kind="property" className="work-issue__quiet" title={t("checklists.empty")} />
            </Group>
          )}
          {checklists.map((checklist) => (
            <ChecklistCard
              key={checklist.id}
              checklist={checklist}
              actors={actors}
              canEdit={canEdit}
              renaming={updateList.isPending && updateList.variables?.checklistId === checklist.id}
              deleting={deleteList.isPending && deleteList.variables?.checklistId === checklist.id}
              addingItem={createItem.isPending && createItem.variables?.checklistId === checklist.id}
              pendingItemId={
                updateItem.isPending && updateItem.variables?.checklistId === checklist.id
                  ? (updateItem.variables.itemId ?? null)
                  : deleteItem.isPending && deleteItem.variables?.checklistId === checklist.id
                    ? (deleteItem.variables.itemId ?? null)
                    : null
              }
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
              onAddItem={(title, onAdded) => {
                setActionError(null);
                createItem.mutate(
                  { workspaceId, issueId: issue.id, checklistId: checklist.id, body: { title } },
                  { onSuccess: onAdded },
                );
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
                    disabled={createList.isPending}
                    autoFocus
                    onChange={(event) => setNewListTitle(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setAddingList(false);
                        setNewListTitle("");
                      }
                    }}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={newListTitle.trim() === ""}
                    loading={createList.isPending}
                  >
                    {t("form.add")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="quiet"
                    disabled={createList.isPending}
                    onClick={() => {
                      setAddingList(false);
                      setNewListTitle("");
                    }}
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
                    setAddingList(true);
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
  checklist,
  actors,
  canEdit,
  renaming,
  deleting,
  addingItem,
  pendingItemId,
  onRename,
  onDelete,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
}: {
  checklist: IssueChecklist;
  actors: Actors;
  canEdit: boolean;
  renaming: boolean;
  deleting: boolean;
  addingItem: boolean;
  pendingItemId: string | null;
  onRename: (title: string) => void;
  onDelete: () => void;
  onAddItem: (title: string, onAdded: () => void) => void;
  onUpdateItem: (
    itemId: string,
    body: { title?: string; done?: boolean; assigneeId?: string | null; dueDate?: string | null },
  ) => void;
  onDeleteItem: (itemId: string) => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(checklist.title);
  const [newItem, setNewItem] = useState("");

  const total = checklist.items.length;
  const done = checklist.items.filter((item) => item.done).length;
  const progressText = t("checklists.progress", { done, total });

  const saveTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed === "" || trimmed === checklist.title) {
      setEditingTitle(false);
      setTitleDraft(checklist.title);
      return;
    }
    onRename(trimmed);
    setEditingTitle(false);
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
                  setEditingTitle(false);
                  setTitleDraft(checklist.title);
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
              onClick={() => {
                setEditingTitle(false);
                setTitleDraft(checklist.title);
              }}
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
                  onClick={() => {
                    setTitleDraft(checklist.title);
                    setEditingTitle(true);
                  }}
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
              item={item}
              actors={actors}
              canEdit={canEdit}
              busy={pendingItemId === item.id}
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
            if (title === "" || addingItem) return;
            onAddItem(title, () => setNewItem(""));
          }}
        >
          <Input
            size="sm"
            aria-label={t("checklists.addItemIn", { title: checklist.title })}
            placeholder={t("checklists.addItemPlaceholder")}
            value={newItem}
            maxLength={ITEM_TITLE_MAX}
            disabled={addingItem}
            onChange={(event) => setNewItem(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="quiet"
            icon={<Plus size={14} />}
            disabled={newItem.trim() === ""}
            loading={addingItem}
          >
            {t("form.add")}
          </Button>
        </form>
      )}
    </Group>
  );
}

function ChecklistItemRow({
  item,
  actors,
  canEdit,
  busy,
  onUpdate,
  onDelete,
}: {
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
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [dueDraft, setDueDraft] = useState(item.dueDate ?? "");
  const [savedDue, setSavedDue] = useState(item.dueDate ?? "");
  if ((item.dueDate ?? "") !== savedDue) {
    setSavedDue(item.dueDate ?? "");
    setDueDraft(item.dueDate ?? "");
  }

  const saveTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed === "" || trimmed === item.title) {
      setEditing(false);
      setTitleDraft(item.title);
      return;
    }
    onUpdate({ title: trimmed });
    setEditing(false);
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
                  setEditing(false);
                  setTitleDraft(item.title);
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
              onClick={() => {
                setEditing(false);
                setTitleDraft(item.title);
              }}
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
          value={dueDraft}
          disabled={!canEdit || busy}
          onChange={(event) => setDueDraft(event.target.value)}
          onBlur={() => {
            const next = dueDraft === "" ? null : dueDraft;
            if (next !== item.dueDate) onUpdate({ dueDate: next });
          }}
        />

        {canEdit && !editing && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Pencil size={14} />}
            aria-label={t("checklists.editItem", { title: item.title })}
            disabled={busy}
            onClick={() => {
              setTitleDraft(item.title);
              setEditing(true);
            }}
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
