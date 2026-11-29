// What a verdict leads to: the veto, which voids it, and its destinations. A destination is a proposal (from the
// synthesis or from whoever runs the debate) that becomes a wiki page or an issue only when they create it, with
// the hash of the proposal shown here; an edit made before creating goes on top of it. A vetoed verdict, or one of
// a private channel's debate, creates nothing.
import { useApiQuery } from "@vanr/client/react";
import type { DebateDestination, DebateDetail } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, Field, Input, Select, SelectItem, Textarea } from "@vanr/ui";
import { useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { type Directory, debateKeys, useDebateOutcome, useLatchedMutation, useMe } from "./shared.tsx";

/** The server's limits on a destination. */
const TITLE_MAX = 200;
const BODY_MAX = 20_000;
const REASON_MAX = 1000;

type Props = { workspaceId: string; debate: DebateDetail; directory: Directory; steers: boolean };

/** Who vetoed the verdict, when and why. */
export function VetoNotice({ debate, directory }: Pick<Props, "debate" | "directory">) {
  const t = useMessages("debates");
  const when = useRelativeTime();
  if (debate.veto === null) return null;
  return (
    <Callout tone="danger" role="status" className="debate-verdict__veto">
      {t("veto.by", {
        name: directory.name({ type: "person", id: debate.veto.by }),
        when: when(debate.veto.at),
        reason: debate.veto.reason,
      })}
    </Callout>
  );
}

/** The way to veto, for a person at the table or whoever runs the debate, while the verdict isn't vetoed. */
export function Veto({ workspaceId, debate, steers }: Props) {
  const t = useMessages("debates");
  const common = useMessages("common");
  const me = useMe(workspaceId);
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const veto = useLatchedMutation("vetoDebate", { invalidates: () => debateKeys(workspaceId, debate.id) });
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (debate.veto !== null) return null;
  const seated = debate.speakers.some((s) => s.type === "person" && s.id === me.id);
  if (!(seated || steers)) return null;
  const send = () => {
    if (reason.trim() === "") return;
    veto.fire(
      { workspaceId, debateId: debate.id, body: { reason: reason.trim() } },
      {
        onSuccess: () => {
          setOpen(false);
          setReason("");
          outcome.done(t("veto.done"));
        },
        onError: (error) => {
          setOpen(false);
          outcome.failed(error);
        },
      },
    );
  };
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)}>
        {t("veto.open")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          size="sm"
          title={t("veto.title")}
          closeLabel={common("action.close")}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                {t("veto.keep")}
              </Button>
              <Button
                variant="danger"
                type="submit"
                form="debate-veto"
                disabled={reason.trim() === ""}
                loading={veto.isPending}
              >
                {t("veto.confirm")}
              </Button>
            </>
          }
        >
          <form
            id="debate-veto"
            className="debate-form"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <p>{t("veto.body")}</p>
            <Field label={t("veto.reason")} required>
              <Textarea
                rows={3}
                value={reason}
                maxLength={REASON_MAX}
                autoFocus
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A debate of a private channel or a DM: the server refuses to turn it into a page or an issue. */
function usePrivate(workspaceId: string, debate: DebateDetail): boolean {
  const channels = useApiQuery("listChannels", { workspaceId });
  if (debate.channelId === null) return false;
  const channel = channels.data?.find((each) => each.id === debate.channelId);
  return channel?.visibility !== "public";
}

export function Destinations({ workspaceId, debate, steers }: Omit<Props, "directory">) {
  const t = useMessages("debates");
  const privateDebate = usePrivate(workspaceId, debate);
  if (debate.status !== "done") return null;
  const accepted = debate.verdictState?.state === "accepted";
  const live = debate.veto === null && !privateDebate;
  if (debate.destinations.length === 0 && !(steers && live)) return null;
  return (
    <section className="debate-section debate-destinations" aria-labelledby="debate-destinations">
      <h2 className="debate-section__title" id="debate-destinations">
        {t("dest.title")}
      </h2>
      <p className="debate-section__note">{privateDebate ? t("dest.private") : t("dest.body")}</p>
      {steers && live && !accepted && <p className="debate-section__note">{t("dest.needsAccept")}</p>}
      {debate.destinations.length > 0 && (
        <ul className="debate-destinations__list">
          {debate.destinations.map((d) => (
            <Destination
              key={d.id}
              workspaceId={workspaceId}
              debateId={debate.id}
              destination={d}
              actionable={steers && live && accepted && d.status === "proposed"}
            />
          ))}
        </ul>
      )}
      {steers && live && <Propose workspaceId={workspaceId} debateId={debate.id} />}
    </section>
  );
}

function Destination({
  workspaceId,
  debateId,
  destination: d,
  actionable,
}: {
  workspaceId: string;
  debateId: string;
  destination: DebateDestination;
  actionable: boolean;
}) {
  const t = useMessages("debates");
  const outcome = useDebateOutcome(workspaceId, debateId);
  const keys = () => debateKeys(workspaceId, debateId);
  const approve = useLatchedMutation("approveDebateDestination", { invalidates: keys });
  const refuse = useLatchedMutation("refuseDebateDestination", { invalidates: keys });
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(d.title);
  const [body, setBody] = useState(d.body);
  const busy = approve.isPending || refuse.isPending;
  const args = { workspaceId, debateId, destinationId: d.id };
  const create = () => {
    const edits = editing
      ? {
          ...(title.trim() !== d.title && title.trim() !== "" && { title: title.trim() }),
          ...(body.trim() !== d.body && body.trim() !== "" && { body: body.trim() }),
        }
      : {};
    approve.fire(
      { ...args, body: { payloadHash: d.payloadHash, ...edits } },
      { onSuccess: () => outcome.done(t(`dest.created.${d.kind}`)), onError: outcome.failed },
    );
  };
  const heading = `${t(`dest.kind.${d.kind}`)}: ${d.title}`;
  return (
    <li className="debate-destination" data-status={d.status}>
      <article aria-label={heading}>
        <header className="debate-post__head">
          <strong>{d.title}</strong>
          <span className="debate-post__kind">{t(`dest.kind.${d.kind}`)}</span>
          <span className="debate-post__kind">{t(`dest.status.${d.status}`)}</span>
          {d.status === "applied" && d.targetId !== undefined && (
            <Target workspaceId={workspaceId} destination={d} />
          )}
        </header>
        {editing ? (
          <div className="debate-form">
            <Field label={t("dest.new.title")}>
              <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
            </Field>
            <Field label={t("dest.new.body")}>
              <Textarea
                rows={5}
                value={body}
                maxLength={BODY_MAX}
                onChange={(event) => setBody(event.target.value)}
              />
            </Field>
          </div>
        ) : (
          <p className="debate-post__body">{d.body}</p>
        )}
        {actionable && (
          <div className="debate-composer__actions">
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                refuse.fire(args, {
                  onSuccess: () => outcome.done(t("dest.refused")),
                  onError: outcome.failed,
                })
              }
            >
              {t("dest.refuse")}
            </Button>
            {!editing && (
              <Button variant="ghost" disabled={busy} onClick={() => setEditing(true)}>
                {t("dest.edit")}
              </Button>
            )}
            <Button variant="primary" disabled={busy} loading={approve.isPending} onClick={create}>
              {t(`dest.create.${d.kind}`)}
            </Button>
          </div>
        )}
      </article>
    </li>
  );
}

/** The link to what an approved destination created: a page by its slug, an issue by its number. */
function Target({ workspaceId, destination }: { workspaceId: string; destination: DebateDestination }) {
  const t = useMessages("debates");
  if (destination.kind === "wiki" && destination.targetId !== undefined)
    return (
      <AppLink className="app-link" route="wikiPage" params={{ workspaceId, pageId: destination.targetId }}>
        {t("dest.open")}
      </AppLink>
    );
  return null;
}

function Propose({ workspaceId, debateId }: { workspaceId: string; debateId: string }) {
  const t = useMessages("debates");
  const outcome = useDebateOutcome(workspaceId, debateId);
  const propose = useLatchedMutation("proposeDebateDestination", {
    invalidates: () => debateKeys(workspaceId, debateId),
  });
  const [kind, setKind] = useState<"wiki" | "issue">("wiki");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const ready = title.trim() !== "" && body.trim() !== "" && !propose.isPending;
  return (
    <details className="debate-destinations__new">
      <summary>{t("dest.new")}</summary>
      <form
        className="debate-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          propose.fire(
            { workspaceId, debateId, body: { kind, title: title.trim(), body: body.trim() } },
            {
              onSuccess: () => {
                setTitle("");
                setBody("");
                outcome.done(t("dest.new.sent"));
              },
              onError: outcome.failed,
            },
          );
        }}
      >
        <div className="debate-form__row">
          <Field label={t("dest.new.kind")}>
            <Select value={kind} onValueChange={(value) => setKind(value === "issue" ? "issue" : "wiki")}>
              <SelectItem value="wiki">{t("dest.kind.wiki")}</SelectItem>
              <SelectItem value="issue">{t("dest.kind.issue")}</SelectItem>
            </Select>
          </Field>
          <Field label={t("dest.new.title")}>
            <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
          </Field>
        </div>
        <Field label={t("dest.new.body")}>
          <Textarea
            rows={4}
            value={body}
            maxLength={BODY_MAX}
            onChange={(event) => setBody(event.target.value)}
          />
        </Field>
        <div className="debate-composer__actions">
          <Button type="submit" disabled={!ready} loading={propose.isPending}>
            {t("dest.new.send")}
          </Button>
        </div>
      </form>
    </details>
  );
}
