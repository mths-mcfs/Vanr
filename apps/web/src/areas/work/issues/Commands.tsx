// The commands of the issue selected on the board or the list (the `.` shortcut): move it to a column,
// set its priority or its assignee, hand it to the Principal Agent or take it back, open it, peek at it or
// copy its link. Typing narrows the list, the arrows walk it and Enter runs the one lit.
import type { Issue, IssueColumn, IssuePatch } from "@vanr/contract";
import { Dialog, DialogContent, Input } from "@vanr/ui";
import { type KeyboardEvent, useId, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import type { Principal } from "./NewIssue.tsx";
import { type Actors, PRIORITIES, useColumnName } from "./shared.tsx";

type Command = { id: string; group: string; label: string; run: () => void };

export function IssueCommands({
  issue,
  link,
  columns,
  actors,
  principal,
  onPatch,
  onOpen,
  onPeek,
  onClose,
}: {
  issue: Issue;
  /** The issue's full address, for "Copy link". */
  link: string;
  columns: readonly IssueColumn[];
  actors: Actors;
  /** The one agent an issue is handed to, when the person may set it to work. */
  principal: Principal | null;
  onPatch: (body: IssuePatch) => void;
  onOpen: () => void;
  onPeek: () => void;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const columnName = useColumnName();
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const listId = useId();
  const go = t("commands.go");
  const move = t("commands.move");
  const priority = t("commands.priority");
  const assign = t("commands.assign");
  const delegate = t("commands.delegate");
  const issueProjectId = issue.projectId ?? null;
  const all: Command[] = [
    { id: "open", group: go, label: t("commands.open"), run: onOpen },
    { id: "peek", group: go, label: t("commands.peek"), run: onPeek },
    {
      id: "copy",
      group: go,
      label: t("commands.copy"),
      run: () => void navigator.clipboard?.writeText(link),
    },
    ...columns
      .filter((column) => (column.projectId ?? null) === issueProjectId && column.id !== issue.columnId)
      .map((column) => ({
        id: `col:${column.id}`,
        group: move,
        label: columnName(column),
        run: () => onPatch({ columnId: column.id }),
      })),
    ...PRIORITIES.filter((level) => level !== issue.priority).map((level) => ({
      id: `pri:${level}`,
      group: priority,
      label: t(`priority.${level}`),
      run: () => onPatch({ priority: level }),
    })),
    ...actors.people
      .filter((person) => person.id !== issue.assignee?.id)
      .map((person) => ({
        id: `asg:${person.id}`,
        group: assign,
        label: person.name,
        run: () => onPatch({ assignee: { type: "person", id: person.id } }),
      })),
    ...(principal === null || principal.id === issue.delegate?.id
      ? []
      : [
          {
            id: "delegate",
            group: delegate,
            label: principal.name,
            run: () => onPatch({ delegate: { type: "agent", id: principal.id } }),
          },
        ]),
    ...(issue.delegate === null
      ? []
      : [
          {
            id: "undelegate",
            group: delegate,
            label: t("commands.undelegate"),
            run: () => onPatch({ delegate: null }),
          },
        ]),
  ];
  const term = query.trim().toLocaleLowerCase();
  const shown =
    term === ""
      ? all
      : all.filter((each) => `${each.group} ${each.label}`.toLocaleLowerCase().includes(term));
  const current = Math.min(at, Math.max(shown.length - 1, 0));
  const fire = (command: Command | undefined) => {
    if (command === undefined) return;
    command.run();
    onClose();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const by = event.key === "ArrowDown" ? 1 : -1;
      setAt((current + by + shown.length) % Math.max(shown.length, 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      fire(shown[current]);
    }
  };
  const lit = shown[current];
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("commands.title", { number: issue.number })}
        closeLabel={common("action.close")}
      >
        <Input
          autoFocus
          value={query}
          placeholder={t("commands.placeholder")}
          aria-label={t("commands.placeholder")}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={lit === undefined ? undefined : `${listId}-${lit.id}`}
          onChange={(event) => {
            setQuery(event.target.value);
            setAt(0);
          }}
          onKeyDown={onKey}
        />
        <div id={listId} className="work-commands" role="listbox" aria-label={t("commands.list")}>
          {shown.length === 0 && <p className="page__muted">{t("commands.none")}</p>}
          {shown.map((command, index) => (
            <div
              key={command.id}
              id={`${listId}-${command.id}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === current}
              className={index === current ? "work-commands__item is-lit" : "work-commands__item"}
              onMouseMove={() => setAt(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                fire(command);
              }}
            >
              <span className="page__muted">{command.group}</span> {command.label}
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
