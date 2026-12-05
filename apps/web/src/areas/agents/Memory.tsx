// What the agent remembers. The short notes sit in three tabs (facts and decisions, lessons and
// preferences, archived), pinned first and then the most recently changed; the search matches the subject
// or the text, ignoring case. Whoever edits the agent rewrites a note, pins it, archives or restores it, and
// takes back a person's edit. Notes come back when the agent records one and again every minute, since
// memories written in channels the person does not follow send them no event. The memory page adds the
// agent's memory files under the same notes.
import { ApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { AgentDetail, Memory, MemoryReview } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Callout,
  Chip,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@vanr/ui";
import { ArrowLeft } from "lucide-react";
import { type ReactNode, useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { type AgentRights, PartError, PartLoading, Section, useAgentRights, useOutcome } from "./shared.tsx";

export const MEMORY_REFRESH_MS = 60_000;
export const MEMORY_TEXT_MAX = 4000;
const GROUPS = ["known", "learned", "archived"] as const;
type Group = (typeof GROUPS)[number];

const isInactive = (memory: Memory): boolean =>
  memory.archived ||
  memory.supersededBy != null ||
  (memory.validUntil != null && Date.parse(memory.validUntil) <= Date.now());

const isScheduled = (memory: Memory): boolean =>
  !isInactive(memory) && memory.validFrom != null && Date.parse(memory.validFrom) > Date.now();

const groupOf = (memory: Memory): Group =>
  isInactive(memory)
    ? "archived"
    : memory.kind === "fact" || memory.kind === "decision"
      ? "known"
      : "learned";

/** The notes of one tab that match the search: pinned first, then the most recently changed. */
export function notesIn(memories: readonly Memory[], group: Group, query: string): Memory[] {
  const q = query.trim().toLowerCase();
  return memories
    .filter((memory) => !isScheduled(memory) && groupOf(memory) === group)
    .filter((memory) => q === "" || `${memory.about ?? ""} ${memory.text}`.toLowerCase().includes(q))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function MemoryScreen() {
  const { workspaceId, agentId } = useRouteParams("agentMemory");
  // Another agent starts over: its search and open tab are its own.
  return <MemoryPage key={`${workspaceId}/${agentId}`} workspaceId={workspaceId} agentId={agentId} />;
}

function MemoryPage({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const t = useMessages("agents");
  const agent = useApiQuery("getAgent", { workspaceId, agentId });
  const rights = useAgentRights(workspaceId, agent.data);
  useDocumentTitle(
    agent.data === undefined ? t("memory.title") : t("memory.pageTitle", { name: agent.data.name }),
  );
  if (agent.isPending) return <ScreenLoading />;
  if (agent.isError) {
    return (
      <div className="page">
        <h1 className="page__title">{t("memory.title")}</h1>
        <PartError title={t("profile.failed")} error={agent.error} onRetry={() => void agent.refetch()} />
      </div>
    );
  }
  return (
    <div className="page page--wide agent-page">
      <AppLink className="app-link agent-back" route="agent" params={{ workspaceId, agentId }}>
        <ArrowLeft size={16} aria-hidden="true" /> {t("memory.back", { name: agent.data.name })}
      </AppLink>
      <header className="agent-cover">
        <AgentSigil
          agentId={agentId}
          appearance={agent.data.appearance}
          name=""
          aria-hidden="true"
          size="lg"
        />
        <h1 className="page__title">{t("memory.pageTitle", { name: agent.data.name })}</h1>
      </header>
      <MemoryPanel agent={agent.data} workspaceId={workspaceId} rights={rights} />
      <MemoryFiles agent={agent.data} workspaceId={workspaceId} />
    </div>
  );
}

export function MemoryPanel({
  agent,
  workspaceId,
  rights,
}: {
  agent: AgentDetail;
  workspaceId: string;
  rights: AgentRights;
}) {
  const t = useMessages("agents");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<Group>("known");
  const memories = useApiQuery(
    "listAgentMemories",
    { workspaceId, agentId: agent.id, query: {} },
    { refetchInterval: MEMORY_REFRESH_MS },
  );
  let body: ReactNode;
  if (memories.isPending) body = <PartLoading />;
  else if (memories.isError)
    body = (
      <PartError title={t("memory.failed")} error={memories.error} onRetry={() => void memories.refetch()} />
    );
  else {
    const notes = memories.data.filter((memory) => memory.path === null);
    const q = query.trim().toLowerCase();
    const scheduled = notes
      .filter(isScheduled)
      .filter((memory) => q === "" || `${memory.about ?? ""} ${memory.text}`.toLowerCase().includes(q))
      .sort((a, b) => Date.parse(a.validFrom ?? "") - Date.parse(b.validFrom ?? ""));
    body = (
      <>
        <Field label={t("memory.search")}>
          <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
        </Field>
        {scheduled.length > 0 && (
          <div className="memory-reviews">
            <div className="memory-reviews__head">
              <h3 className="memory-reviews__title">
                {t("memory.scheduledTitle", { count: scheduled.length })}
              </h3>
            </div>
            <ul className="memory-list" aria-label={t("memory.scheduledTitle", { count: scheduled.length })}>
              {scheduled.map((memory) => (
                <Note
                  key={memory.id}
                  memory={memory}
                  agentId={agent.id}
                  workspaceId={workspaceId}
                  editable={rights.editLook}
                />
              ))}
            </ul>
          </div>
        )}
        <Tabs value={tab} onValueChange={(next) => setTab(GROUPS.find((group) => group === next) ?? "known")}>
          <TabsList aria-label={t("memory.title")}>
            {GROUPS.map((group) => (
              <TabsTrigger key={group} value={group}>
                {t(`memory.tab.${group}`, { count: notesIn(notes, group, "").length })}
              </TabsTrigger>
            ))}
          </TabsList>
          {GROUPS.map((group) => {
            const shown = notesIn(notes, group, query);
            const total = notesIn(notes, group, "").length;
            return (
              <TabsContent key={group} value={group}>
                {total === 0 ? (
                  <p className="page__muted">{t(`memory.empty.${group}`)}</p>
                ) : shown.length === 0 ? (
                  <p className="page__muted" role="status">
                    {t("memory.noMatch", { query: query.trim() })}
                  </p>
                ) : (
                  <ul className="memory-list" aria-label={t(`memory.tab.${group}`, { count: total })}>
                    {shown.map((memory) => (
                      <Note
                        key={memory.id}
                        memory={memory}
                        agentId={agent.id}
                        workspaceId={workspaceId}
                        editable={rights.editLook}
                      />
                    ))}
                  </ul>
                )}
              </TabsContent>
            );
          })}
        </Tabs>
      </>
    );
  }
  return (
    <Section title={t("memory.title")} help={t("memory.help")}>
      <MemoryReviewQueue agent={agent} workspaceId={workspaceId} memories={memories.data ?? []} />
      {body}
    </Section>
  );
}

function isContradictionReview(review: MemoryReview): boolean {
  return review.reason === "contradiction" || review.reasons.includes("contradiction");
}

function MemoryReviewQueue({
  agent,
  workspaceId,
  memories,
}: {
  agent: AgentDetail;
  workspaceId: string;
  memories: readonly Memory[];
}) {
  const t = useMessages("agents");
  const reviews = useApiQuery(
    "listMemoryReviews",
    { workspaceId, query: { agentId: agent.id, includeWorkspace: true } },
    { refetchInterval: MEMORY_REFRESH_MS },
  );
  if (reviews.isPending) return null;
  if (reviews.isError) {
    // Legacy servers or test stubs without the review queue return 404/501; keep the memory panel usable.
    if (reviews.error instanceof ApiError && (reviews.error.status === 404 || reviews.error.status === 501)) {
      return null;
    }
    return (
      <PartError
        title={t("memory.reviewsFailed")}
        error={reviews.error}
        onRetry={() => void reviews.refetch()}
      />
    );
  }
  const pending = reviews.data.filter((review) => review.status === "pending");
  if (pending.length === 0) return null;
  return (
    <div className="memory-reviews">
      <div className="memory-reviews__head">
        <h3 className="memory-reviews__title">{t("memory.reviewsTitle", { count: pending.length })}</h3>
        <p className="page__muted">{t("memory.reviewsHelp")}</p>
      </div>
      <ul className="memory-review-list" aria-label={t("memory.reviewsTitle", { count: pending.length })}>
        {pending.map((review) => (
          <ReviewCard
            key={review.id}
            review={review}
            existing={
              review.conflictingMemory ??
              (review.conflictingMemoryId
                ? (memories.find((memory) => memory.id === review.conflictingMemoryId) ?? null)
                : null)
            }
            agentId={agent.id}
            workspaceId={workspaceId}
          />
        ))}
      </ul>
    </div>
  );
}

function ReviewCard({
  review,
  existing,
  agentId,
  workspaceId,
}: {
  review: MemoryReview;
  existing: { text: string; about: string | null; path: string | null } | null;
  agentId: string;
  workspaceId: string;
}) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const contradiction = isContradictionReview(review);
  const invalidates = () => [
    { method: "listMemoryReviews" as const, args: { workspaceId } },
    { method: "listAgentMemories" as const, args: { workspaceId, agentId } },
  ];
  const approve = useApiMutation("approveMemoryReview", { invalidates });
  const reject = useApiMutation("rejectMemoryReview", { invalidates });
  const busy = approve.isPending || reject.isPending;
  const args = { workspaceId, memoryReviewId: review.id };
  const subject = review.about ?? existing?.about ?? review.path ?? existing?.path ?? null;
  const title = contradiction
    ? subject
      ? t("memory.review.contradictionTitle", { subject })
      : t("memory.review.contradictionTitlePlain")
    : review.op === "archive"
      ? t("memory.review.archiveTitle")
      : review.op === "rename"
        ? t("memory.review.renameTitle")
        : t("memory.review.untrustedTitle");
  const isNonTextMutation = review.op === "archive" || review.op === "rename";
  const samePathConflict =
    contradiction && review.path !== null && existing?.path != null && review.path === existing.path;
  const sourceReasons = review.reasons.filter((reason) => reason !== "contradiction");
  const actions = contradiction ? (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() =>
          reject.mutate(
            { ...args, body: { note: "keep_existing" } },
            {
              onSuccess: () => outcome.done(t("memory.review.keptExisting")),
              onError: outcome.failed,
            },
          )
        }
      >
        {t("memory.review.keepExisting")}
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={busy}
        loading={approve.isPending}
        onClick={() =>
          approve.mutate(
            { ...args, body: { resolution: "supersede" } },
            {
              onSuccess: () => outcome.done(t("memory.review.supersededOld")),
              onError: outcome.failed,
            },
          )
        }
      >
        {t("memory.review.supersede")}
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={busy || samePathConflict}
        title={samePathConflict ? t("memory.review.samePathNoKeepBoth") : undefined}
        onClick={() =>
          approve.mutate(
            { ...args, body: { resolution: "keep_both" } },
            {
              onSuccess: () => outcome.done(t("memory.review.keptBoth")),
              onError: outcome.failed,
            },
          )
        }
      >
        {t("memory.review.keepBoth")}
      </Button>
    </>
  ) : (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() =>
          reject.mutate(
            { ...args, body: {} },
            {
              onSuccess: () => outcome.done(t("memory.review.rejected")),
              onError: outcome.failed,
            },
          )
        }
      >
        {t("memory.review.reject")}
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={busy}
        loading={approve.isPending}
        onClick={() =>
          approve.mutate(
            { ...args, body: {} },
            {
              onSuccess: () => outcome.done(t("memory.review.approved")),
              onError: outcome.failed,
            },
          )
        }
      >
        {t("memory.review.approve")}
      </Button>
    </>
  );

  return (
    <li>
      <Callout tone="decision" className="memory-review__card" title={title} actions={actions}>
        <div className="memory-review__meta">
          <Chip>{t(contradiction ? "memory.review.contradiction" : "memory.review.untrusted")}</Chip>
          {isNonTextMutation && (
            <Chip>{t(review.op === "archive" ? "memory.review.op.archive" : "memory.review.op.rename")}</Chip>
          )}
          <Chip>{t(`memory.kind.${review.kind}`)}</Chip>
          {review.about !== null && <span>{t("memory.about", { about: review.about })}</span>}
          {review.path !== null && <code>{review.path}</code>}
          {review.op === "rename" && review.newPath !== null && (
            <span>{t("memory.review.renameTo", { newPath: review.newPath })}</span>
          )}
          {review.origin.channel != null && review.origin.channel !== "" && (
            <span>{review.origin.channel}</span>
          )}
          {sourceReasons.length > 0 && <span className="page__muted">{sourceReasons.join(", ")}</span>}
        </div>
        {contradiction && existing ? (
          <div className="memory-review__compare">
            <div className="memory-review__side">
              <span className="memory-review__label">{t("memory.review.existing")}</span>
              <p className="memory-review__text">{existing.text}</p>
            </div>
            <div className="memory-review__side">
              <span className="memory-review__label">{t("memory.review.proposed")}</span>
              <p className="memory-review__text">{review.text}</p>
            </div>
          </div>
        ) : (
          <div className="memory-review__side">
            <span className="memory-review__label">
              {t(isNonTextMutation ? "memory.review.currentNote" : "memory.review.proposed")}
            </span>
            <p className="memory-review__text">{review.text}</p>
          </div>
        )}
      </Callout>
    </li>
  );
}

function Note({
  memory,
  agentId,
  workspaceId,
  editable,
}: {
  memory: Memory;
  agentId: string;
  workspaceId: string;
  editable: boolean;
}) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.text);
  // The version the edit started from: a save on top of another change is refused, not written over it.
  const [base, setBase] = useState(memory.sha256);
  const [history, setHistory] = useState(false);
  const invalidates = () => [{ method: "listAgentMemories" as const, args: { workspaceId, agentId } }];
  const rewrite = useApiMutation("updateMemory", { invalidates });
  const pin = useApiMutation("setMemoryPinned", { invalidates });
  const archive = useApiMutation("setMemoryArchived", { invalidates });
  const revert = useApiMutation("revertMemory", { invalidates });
  const busy = rewrite.isPending || pin.isPending || archive.isPending || revert.isPending;
  const args = { workspaceId, memoryId: memory.id };
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(memory.updatedAt));
  const label = memory.about ?? memory.text.slice(0, 40);
  const superseded = memory.supersededBy != null;
  const inactive = isInactive(memory);
  const scheduled = isScheduled(memory);
  return (
    <li className="memory-note">
      {editing ? (
        <form
          className="section-form"
          aria-label={t("memory.edit", { about: label })}
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim() === "") return;
            rewrite.mutate(
              { ...args, body: { text: text.trim(), expectedSha256: base } },
              {
                onSuccess: () => {
                  setEditing(false);
                  outcome.done(t("memory.saved"));
                },
                onError: outcome.failed,
              },
            );
          }}
        >
          <Field label={t("memory.text")}>
            <Textarea
              rows={3}
              value={text}
              disabled={rewrite.isPending}
              maxLength={MEMORY_TEXT_MAX}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          <div className="section-form__actions">
            <Button variant="ghost" onClick={() => setEditing(false)}>
              {t("instructions.discard")}
            </Button>
            <Button type="submit" variant="primary" disabled={text.trim() === ""} loading={rewrite.isPending}>
              {t("memory.save")}
            </Button>
          </div>
        </form>
      ) : (
        <p className="memory-note__text">{memory.text}</p>
      )}
      <p className="memory-note__meta">
        <Chip>{t(`memory.kind.${memory.kind}`)}</Chip>
        {memory.pinned && <Chip>{t("memory.pinned")}</Chip>}
        {memory.verified && <Chip>{t("memory.verified")}</Chip>}
        {memory.untrustedSource && <Chip>{t("memory.untrusted")}</Chip>}
        {memory.supersededBy != null && <Chip>{t("memory.superseded")}</Chip>}
        {scheduled && <Chip>{t("memory.scheduled")}</Chip>}
        {memory.about !== null && <span>{t("memory.about", { about: memory.about })}</span>}
        {/* The server names the channel with its # already, and only for someone who may read it. */}
        {memory.origin?.channel != null && memory.origin.channel !== "" && (
          <span>{memory.origin.channel}</span>
        )}
        <span className="page__muted">{when}</span>
        {scheduled && memory.validFrom != null && (
          <span className="page__muted">
            {t("memory.validFrom", {
              when: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
                new Date(memory.validFrom),
              ),
            })}
          </span>
        )}
        {memory.validUntil != null && (
          <span className="page__muted">
            {t("memory.validUntil", {
              when: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
                new Date(memory.validUntil),
              ),
            })}
          </span>
        )}
        {memory.uses > 0 && <span className="page__muted">{t("memory.uses", { count: memory.uses })}</span>}
      </p>
      <div className="memory-note__actions">
        <Button variant="ghost" size="sm" onClick={() => setHistory(true)}>
          {t("memory.history")}
        </Button>
        {editable && !editing && (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                // The draft starts from the note as it is now, not as it was when the list first loaded.
                setText(memory.text);
                setBase(memory.sha256);
                setEditing(true);
              }}
            >
              {t("memory.editAction")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                pin.mutate({ ...args, body: { pinned: !memory.pinned } }, { onError: outcome.failed })
              }
            >
              {t(memory.pinned ? "memory.unpin" : "memory.pin")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || superseded}
              title={superseded ? t("error.memory.superseded") : undefined}
              onClick={() =>
                archive.mutate(
                  { ...args, body: { archived: !inactive } },
                  {
                    onSuccess: () => outcome.done(t(inactive ? "memory.restored" : "memory.archivedDone")),
                    onError: outcome.failed,
                  },
                )
              }
            >
              {t(inactive ? "memory.restore" : "memory.archive")}
            </Button>
            {memory.editorUserId !== null && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  revert.mutate(args, {
                    onSuccess: () => outcome.done(t("memory.reverted")),
                    onError: outcome.failed,
                  })
                }
              >
                {t("memory.revert")}
              </Button>
            )}
          </>
        )}
      </div>
      {history && <History memory={memory} workspaceId={workspaceId} onClose={() => setHistory(false)} />}
    </li>
  );
}

function History({
  memory,
  workspaceId,
  onClose,
}: {
  memory: Memory;
  workspaceId: string;
  onClose: () => void;
}) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const { locale } = useLocale();
  const versions = useApiQuery("listMemoryVersions", { workspaceId, memoryId: memory.id });
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  let body: ReactNode;
  if (versions.isPending) body = <PartLoading />;
  else if (versions.isError)
    body = (
      <PartError
        title={t("memory.historyFailed")}
        error={versions.error}
        onRetry={() => void versions.refetch()}
      />
    );
  else
    body = (
      <ol className="agent-history" aria-label={t("memory.history")}>
        {[...versions.data]
          .sort((a, b) => b.seq - a.seq)
          .map((version) => (
            <li key={version.id} className="agent-history__item">
              <div className="agent-history__line">
                <strong>{t("history.version", { seq: version.seq })}</strong>
                <span>{t(`memory.op.${version.op}`)}</span>
                <span className="page__muted">{when.format(new Date(version.createdAt))}</span>
              </div>
              <p>{version.text}</p>
            </li>
          ))}
      </ol>
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="lg" closeLabel={common("action.close")} title={t("memory.historyTitle")}>
        {body}
      </DialogContent>
    </Dialog>
  );
}

/** The agent's memory files (`clients/acme.md`), read-only here. */
function MemoryFiles({ agent, workspaceId }: { agent: AgentDetail; workspaceId: string }) {
  const t = useMessages("agents");
  const memories = useApiQuery(
    "listAgentMemories",
    { workspaceId, agentId: agent.id, query: {} },
    { refetchInterval: MEMORY_REFRESH_MS },
  );
  const files = (memories.data ?? []).filter((memory) => memory.path !== null && !memory.archived);
  if (!memories.isSuccess) return null;
  return (
    <Section title={t("memory.files")} help={t("memory.filesHelp")}>
      {files.length === 0 ? (
        <EmptyState title={t("memory.filesEmpty")} />
      ) : (
        <ul className="memory-list" aria-label={t("memory.files")}>
          {files.map((file) => (
            <li key={file.id} className="memory-note">
              <details>
                <summary>
                  <code>{file.path}</code>
                </summary>
                <p className="memory-note__text">{file.text}</p>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
