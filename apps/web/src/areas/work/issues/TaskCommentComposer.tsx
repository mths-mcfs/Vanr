// Task comment composer with @person mention autocomplete, @page / [[page]] typed Wiki page
// references (sent in `pageRefs` without ever inserting `@agent-handle` into plain text so pages
// named after an agent never trigger an agent session), and project-scoped file attachments.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type {
  FileDetail,
  Issue,
  IssueCommentInput,
  IssuePageRef,
  ProjectVisibility,
  WikiPageSummary,
} from "@vanr/contract";
import { Button, Callout, Textarea } from "@vanr/ui";
import { ArrowUp, BookOpen, Paperclip, RotateCw, User, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useMemo, useRef, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { useDraft } from "../../../session/react.tsx";
import { type UploadItem, useUploadQueue } from "../../files/drive/upload-queue.ts";
import { type Actors, COMMENT_MAX, useOutcome } from "./shared.tsx";

export const COMMENT_FILES_MAX = 10;
export const COMMENT_PAGE_REFS_MAX = 20;

type Trigger =
  | { kind: "at"; start: number; end: number; query: string }
  | { kind: "wiki"; start: number; end: number; query: string };

type IndexedWikiPage = WikiPageSummary & { id: string };

type SuggestionOption =
  | { kind: "person"; id: string; name: string; handle: string }
  | { kind: "page"; page: IndexedWikiPage };

function detectTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  const wikiMatch = /\[\[([^[\]\n]*)$/.exec(before);
  if (wikiMatch !== null) {
    return {
      kind: "wiki",
      start: caret - wikiMatch[0].length,
      end: caret,
      query: wikiMatch[1] ?? "",
    };
  }
  const atMatch = /(?:^|[\s(])(@([^\s@]{0,64}))$/.exec(before);
  if (atMatch !== null) {
    const token = atMatch[1] ?? "";
    return {
      kind: "at",
      start: caret - token.length,
      end: caret,
      query: atMatch[2] ?? "",
    };
  }
  return null;
}

function removeTrigger(text: string, trigger: Trigger): { nextText: string; nextCaret: number } {
  const before = text.slice(0, trigger.start);
  let after = text.slice(trigger.end);
  if (trigger.kind === "wiki" && after.startsWith("]]")) {
    after = after.slice(2);
  }
  if (before.endsWith(" ") && after.startsWith(" ")) {
    after = after.slice(1);
  }
  return { nextText: `${before}${after}`, nextCaret: before.length };
}

export function TaskCommentComposer({
  workspaceId,
  issue,
  projectVisibility,
  actors,
  canComment,
}: {
  workspaceId: string;
  issue: Issue;
  projectVisibility: ProjectVisibility | null;
  actors: Actors;
  canComment: boolean;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [text, setText, discard] = useDraft(`work.issue-comment.${issue.id}`);
  const [caret, setCaret] = useState(text.length);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pageRefs, setPageRefs] = useState<IssuePageRef[]>([]);
  const [uploadedByItem, setUploadedByItem] = useState<ReadonlyMap<string, FileDetail>>(() => new Map());
  const [notice, setNotice] = useState<string | null>(null);

  const onUploadDone = useCallback(
    (detail: FileDetail, item: UploadItem) => {
      setUploadedByItem((current) => new Map(current).set(item.id, detail));
      void queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listFiles", args: { workspaceId } }),
      });
    },
    [client, queryClient, workspaceId],
  );

  const uploads = useUploadQueue(workspaceId, onUploadDone);
  const uploading = uploads.items.some(
    (item) => item.state === "queued" || item.state === "sending" || item.state === "paused",
  );
  const readyFileIds = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of uploads.items) {
      const detail = uploadedByItem.get(item.id);
      if (detail !== undefined && !seen.has(detail.id)) {
        seen.add(detail.id);
        out.push(detail.id);
      }
    }
    return out;
  }, [uploadedByItem, uploads.items]);

  const rawTrigger = canComment ? detectTrigger(text, caret) : null;
  const triggerKey =
    rawTrigger === null ? null : `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}`;
  const trigger = triggerKey !== null && dismissedAt === triggerKey ? null : rawTrigger;

  const isPrivateProject = projectVisibility === "private" && issue.projectId != null;

  // Query workspace members and (for private projects) project members on demand while @ menu is open.
  const membersQuery = useApiQuery(
    "listMembers",
    { workspaceId },
    { enabled: canComment && trigger?.kind === "at" },
  );
  const privateMembersQuery = useApiQuery(
    "listProjectMembers",
    { workspaceId, projectId: issue.projectId ?? "" },
    { enabled: canComment && trigger?.kind === "at" && isPrivateProject },
  );

  // Query readable Wiki pages only when the @ or [[ autocomplete is open.
  const wikiPagesQuery = useApiQuery(
    "listWikiPages",
    { workspaceId },
    { enabled: canComment && trigger !== null },
  );

  const mentionablePeople = useMemo(() => {
    if (!isPrivateProject) return actors.people;
    if (privateMembersQuery.isError || privateMembersQuery.data === undefined) return [];
    const projectUserIds = new Set(privateMembersQuery.data.map((member) => member.userId));
    const adminUserIds = new Set(
      (membersQuery.data ?? [])
        .filter((member) => member.role === "admin" || member.role === "owner")
        .map((member) => member.userId),
    );
    return actors.people.filter((person) => projectUserIds.has(person.id) || adminUserIds.has(person.id));
  }, [
    actors.people,
    isPrivateProject,
    membersQuery.data,
    privateMembersQuery.data,
    privateMembersQuery.isError,
  ]);

  const { peopleMatches, pageMatches, options } = useMemo(() => {
    if (trigger === null) {
      return {
        peopleMatches: [] as readonly { id: string; name: string; handle: string }[],
        pageMatches: [] as readonly IndexedWikiPage[],
        options: [] as readonly SuggestionOption[],
      };
    }
    const needle = trigger.query.trim().toLowerCase();
    const matchedPeople =
      trigger.kind === "at"
        ? mentionablePeople
            .filter(
              (person) =>
                needle === "" ||
                person.name.toLowerCase().includes(needle) ||
                person.handle.toLowerCase().includes(needle),
            )
            .slice(0, 8)
        : [];

    const selectedPageIds = new Set(pageRefs.map((ref) => ref.pageId));
    const matchedPages = (wikiPagesQuery.data ?? [])
      .filter((page): page is IndexedWikiPage => typeof page.id === "string" && page.id !== "")
      .filter((page) => !selectedPageIds.has(page.id))
      .filter(
        (page) =>
          needle === "" ||
          page.title.toLowerCase().includes(needle) ||
          page.slug.toLowerCase().includes(needle) ||
          page.folder.toLowerCase().includes(needle),
      )
      .slice(0, 8);

    const combined: SuggestionOption[] = [
      ...matchedPeople.map((person) => ({
        kind: "person" as const,
        id: person.id,
        name: person.name,
        handle: person.handle,
      })),
      ...matchedPages.map((page) => ({ kind: "page" as const, page })),
    ];
    return { peopleMatches: matchedPeople, pageMatches: matchedPages, options: combined };
  }, [mentionablePeople, pageRefs, trigger, wikiPagesQuery.data]);

  const [trackedTrigger, setTrackedTrigger] = useState(triggerKey);
  if (trackedTrigger !== triggerKey) {
    setTrackedTrigger(triggerKey);
    setActiveIndex(0);
  }

  const comment = useApiMutation("createIssueComment", {
    invalidates: () => [
      { method: "getIssueActivity", args: { workspaceId, issueId: issue.id } },
      { method: "listIssueSessions", args: { workspaceId, issueId: issue.id } },
    ],
    onError: (error) => outcome.failed(error),
  });

  const focusWithCaret = (nextCaret: number) => {
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (node === null) return;
      node.focus();
      node.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const selectOption = (option: SuggestionOption) => {
    if (trigger === null) return;
    setNotice(null);
    if (option.kind === "person") {
      const inserted = `@${option.handle} `;
      const nextText = `${text.slice(0, trigger.start)}${inserted}${text.slice(trigger.end)}`;
      const nextCaret = trigger.start + inserted.length;
      setText(nextText);
      setCaret(nextCaret);
      setDismissedAt(null);
      focusWithCaret(nextCaret);
      return;
    }

    // Typed Wiki page reference: strip the `@query` or `[[query` trigger from text so a page named
    // after an agent (e.g. `scout-roadmap`) NEVER inserts `@handle` into comment text.
    const { nextText, nextCaret } = removeTrigger(text, trigger);
    setText(nextText);
    setCaret(nextCaret);
    setDismissedAt(null);
    setPageRefs((current) => {
      if (current.some((ref) => ref.pageId === option.page.id)) return current;
      if (current.length >= COMMENT_PAGE_REFS_MAX) {
        setNotice(t("composer.pageRefsLimit", { max: COMMENT_PAGE_REFS_MAX }));
        return current;
      }
      return [...current, { pageId: option.page.id, slug: option.page.slug, title: option.page.title }];
    });
    focusWithCaret(nextCaret);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (trigger === null) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedAt(triggerKey);
      return;
    }
    if (options.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current + 1) % options.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (current - 1 + options.length) % options.length);
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const picked = options[activeIndex];
      if (picked !== undefined) {
        event.preventDefault();
        selectOption(picked);
      }
    }
  };

  const addFiles = (files: readonly File[]) => {
    if (!canComment || files.length === 0) return;
    const room = COMMENT_FILES_MAX - uploads.items.length;
    if (files.length > room) {
      setNotice(t("composer.filesLimit", { max: COMMENT_FILES_MAX }));
    } else {
      setNotice(null);
    }
    const taken = files.slice(0, Math.max(0, room));
    if (taken.length === 0) return;
    uploads.add(taken, {
      ...(issue.projectId != null && { projectId: issue.projectId }),
      ...(issue.channelId !== null && { channelId: issue.channelId }),
    });
  };

  const removeUpload = (itemId: string) => {
    setUploadedByItem((current) => {
      const next = new Map(current);
      next.delete(itemId);
      return next;
    });
    setNotice(null);
    uploads.cancel(itemId);
  };

  const send = () => {
    const bodyText = text.trim();
    if (!canComment || bodyText === "" || comment.isPending) return;
    if (uploading) {
      setNotice(t("composer.waitUploads"));
      return;
    }
    const body: IssueCommentInput = {
      text: bodyText,
      ...(readyFileIds.length > 0 && { attachedFileIds: readyFileIds }),
      ...(pageRefs.length > 0 && {
        pageRefs: pageRefs.map(({ pageId, title }) => ({ pageId, title })),
      }),
    };
    comment.mutate(
      { workspaceId, issueId: issue.id, body },
      {
        onSuccess: () => {
          setText("");
          discard();
          setCaret(0);
          setDismissedAt(null);
          setPageRefs([]);
          setUploadedByItem(new Map());
          setNotice(null);
          for (const item of uploads.items) uploads.cancel(item.id);
          outcome.done(t("issue.commented"));
        },
      },
    );
  };

  const menuOpen = canComment && trigger !== null;
  const hasChips = pageRefs.length > 0 || uploads.items.length > 0;

  return (
    <div className="work-composer-wrap">
      {notice !== null && (
        <Callout tone="warning" role="status">
          {notice}
        </Callout>
      )}

      {menuOpen && (
        <div className="work-composer__menu" role="listbox" aria-label={t("composer.suggestions")}>
          {options.length === 0 ? (
            <p className="work-tags__quiet">{t("composer.noMatches")}</p>
          ) : (
            <>
              {peopleMatches.length > 0 && (
                <div>
                  <p className="work-composer__group-label">{t("composer.peopleGroup")}</p>
                  {peopleMatches.map((person, index) => {
                    const active = index === activeIndex;
                    return (
                      <button
                        key={person.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={active ? "work-composer__option is-active" : "work-composer__option"}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() =>
                          selectOption({
                            kind: "person",
                            id: person.id,
                            name: person.name,
                            handle: person.handle,
                          })
                        }
                      >
                        <span>
                          <User size={13} aria-hidden="true" /> {person.name}
                        </span>
                        <span className="work-composer__option-sub">@{person.handle}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {pageMatches.length > 0 && (
                <div>
                  <p className="work-composer__group-label">{t("composer.pagesGroup")}</p>
                  {pageMatches.map((page, offset) => {
                    const index = peopleMatches.length + offset;
                    const active = index === activeIndex;
                    return (
                      <button
                        key={page.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={active ? "work-composer__option is-active" : "work-composer__option"}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => selectOption({ kind: "page", page })}
                      >
                        <span>
                          <BookOpen size={13} aria-hidden="true" /> {page.title}
                        </span>
                        {page.folder !== "" && (
                          <span className="work-composer__option-sub">{page.folder}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <form
        className="work-composer work-composer--rich"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        {hasChips && (
          <>
            {pageRefs.length > 0 && (
              <ul className="work-composer__chips" aria-label={t("composer.pageRefs")}>
                {pageRefs.map((ref) => (
                  <li key={ref.pageId} className="work-composer__chip">
                    <BookOpen size={12} aria-hidden="true" />
                    <span>{ref.title}</span>
                    <button
                      type="button"
                      className="work-composer__chip-btn"
                      aria-label={t("composer.removePageRef", { title: ref.title })}
                      disabled={comment.isPending}
                      onClick={() => {
                        setPageRefs((current) => current.filter((item) => item.pageId !== ref.pageId));
                        setNotice(null);
                      }}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {uploads.items.length > 0 && (
              <ul className="work-composer__chips" aria-label={t("composer.attachments")}>
                {uploads.items.map((item) => {
                  const failed = item.state === "failed" || item.state === "tooBig";
                  const pending =
                    item.state === "queued" || item.state === "sending" || item.state === "paused";
                  return (
                    <li
                      key={item.id}
                      className={failed ? "work-composer__chip is-error" : "work-composer__chip"}
                    >
                      <Paperclip size={12} aria-hidden="true" />
                      <span>{item.file.name}</span>
                      {pending && <span>({t("composer.uploading")})</span>}
                      {failed && <span>({t("composer.uploadFailed")})</span>}
                      {item.state === "failed" && (
                        <button
                          type="button"
                          className="work-composer__chip-btn"
                          aria-label={t("composer.retryUpload", { name: item.file.name })}
                          onClick={() => uploads.resume(item.id)}
                        >
                          <RotateCw size={12} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="work-composer__chip-btn"
                        aria-label={t("composer.removeAttachment", { name: item.file.name })}
                        disabled={comment.isPending}
                        onClick={() => removeUpload(item.id)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}

        <Textarea
          ref={textareaRef}
          className="work-composer__field"
          rows={2}
          aria-label={t("issue.comment")}
          value={text}
          maxLength={COMMENT_MAX}
          placeholder={t("issue.commentPlaceholder")}
          // What is typed while it goes out would be emptied with what went out.
          disabled={!canComment || comment.isPending}
          onChange={(event) => {
            setText(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
            setDismissedAt(null);
          }}
          onSelect={(event) => {
            const target = event.currentTarget;
            setCaret(target.selectionStart ?? target.value.length);
          }}
          onKeyDown={handleKeyDown}
        />

        <div className="work-composer__bar">
          <div className="work-composer__tools">
            {canComment && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  aria-label={t("composer.attachFile")}
                  data-testid="comment-attachments-upload"
                  disabled={comment.isPending || uploads.items.length >= COMMENT_FILES_MAX}
                  onChange={(event) => {
                    const picked = event.target.files ? [...event.target.files] : [];
                    event.target.value = "";
                    addFiles(picked);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  icon={<Paperclip size={15} />}
                  aria-label={t("composer.attachFile")}
                  disabled={comment.isPending || uploads.items.length >= COMMENT_FILES_MAX}
                  onClick={() => fileInputRef.current?.click()}
                />
              </>
            )}
          </div>
          <Button
            className="work-composer__send"
            variant="primary"
            size="sm"
            type="submit"
            icon={<ArrowUp size={16} />}
            aria-label={t("issue.commentSend")}
            disabled={!canComment || text.trim() === "" || uploading}
            loading={comment.isPending}
          />
        </div>
      </form>
    </div>
  );
}
