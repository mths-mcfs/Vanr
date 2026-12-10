// The veto of a verdict, and where a verdict goes: proposals of a wiki page or an issue, each created only
// when whoever runs the debate approves it, as a group of the debate's page.
import { useApiQuery } from "@vanr/client/react";
import type { DebateDestination, DebateDetail } from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  Input,
  Row,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { TextRow } from "./parts.tsx";
import { type Directory, debateKeys, useDebateOutcome, useLatchedMutation, useMe } from "./shared.tsx";

const TITLE_MAX = 200;
const BODY_MAX = 20_000;
const REASON_MAX = 1000;

type Props = { workspaceId: string; debate: DebateDetail; directory: Directory; steers: boolean };

export function VetoNotice({ debate, directory }: Pick<Props, "debate" | "directory">) {
  const t = useMessages("debates");
  const when = useRelativeTime();
  if (debate.veto === null) return null;
  return (
    <TextRow tone="danger" role="status">
      {t("veto.by", {
        name: directory.name({ type: "person", id: debate.veto.by }),
        when: when(debate.veto.at),
        reason: debate.veto.reason,
      })}
    </TextRow>
  );
}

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
      <Button variant="quiet" onClick={() => setOpen(true)}>
        {t("veto.open")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          size="sm"
          title={t("veto.title")}
          closeLabel={common("action.close")}
          footer={
            <>
              <Button variant="quiet" onClick={() => setOpen(false)}>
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
    <Group label={t("dest.title")}>
      <TextRow tone="muted">{privateDebate ? t("dest.private") : t("dest.body")}</TextRow>
      {steers && live && !accepted && <TextRow tone="muted">{t("dest.needsAccept")}</TextRow>}
      {debate.destinations.map((d) => (
        <Destination
          key={d.id}
          workspaceId={workspaceId}
          debateId={debate.id}
          destination={d}
          actionable={steers && live && accepted && d.status === "proposed"}
        />
      ))}
      {steers && live && <Propose workspaceId={workspaceId} debateId={debate.id} />}
    </Group>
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
  const editedEmpty = editing && (title.trim() === "" || body.trim() === "");
  const args = { workspaceId, debateId, destinationId: d.id };
  const create = () => {
    if (editedEmpty) return;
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
    <article className="debate-destination" data-status={d.status} aria-label={heading}>
      <Row
        title={d.title}
        detail={t(`dest.kind.${d.kind}`)}
        value={t(`dest.status.${d.status}`)}
        valueTone={actionable ? "decision" : "muted"}
        link={
          d.status === "applied" && d.kind === "wiki" && d.targetId !== undefined ? (
            <AppLink
              route="wikiPage"
              params={{ workspaceId, pageId: d.targetId }}
              aria-label={t("dest.open")}
            />
          ) : undefined
        }
      />
      {editing ? (
        <>
          <div className="debate-field">
            <Field label={t("dest.new.title")}>
              <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
            </Field>
          </div>
          <div className="debate-field">
            <Field label={t("dest.new.body")}>
              <Textarea
                rows={5}
                value={body}
                maxLength={BODY_MAX}
                onChange={(event) => setBody(event.target.value)}
              />
            </Field>
          </div>
        </>
      ) : (
        <TextRow>{d.body}</TextRow>
      )}
      {actionable && (
        <GroupActions>
          <Button
            variant="quiet"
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
            <Button variant="quiet" disabled={busy} onClick={() => setEditing(true)}>
              {t("dest.edit")}
            </Button>
          )}
          <Button
            variant="primary"
            disabled={busy || editedEmpty}
            loading={approve.isPending}
            onClick={create}
          >
            {t(`dest.create.${d.kind}`)}
          </Button>
        </GroupActions>
      )}
    </article>
  );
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
  const [opened, setOpened] = useState(false);
  if (!opened) return <Row title={t("dest.new")} trailing="chevron" onClick={() => setOpened(true)} />;
  return (
    <form
      className="debate-destination"
      aria-label={t("dest.new")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        propose.fire(
          { workspaceId, debateId, body: { kind, title: title.trim(), body: body.trim() } },
          {
            onSuccess: () => {
              setTitle("");
              setBody("");
              setOpened(false);
              outcome.done(t("dest.new.sent"));
            },
            onError: outcome.failed,
          },
        );
      }}
    >
      <Row
        kind="property"
        title={t("dest.new.kind")}
        value={
          <Select
            aria-label={t("dest.new.kind")}
            value={kind}
            onValueChange={(value) => setKind(value === "issue" ? "issue" : "wiki")}
          >
            <SelectItem value="wiki">{t("dest.kind.wiki")}</SelectItem>
            <SelectItem value="issue">{t("dest.kind.issue")}</SelectItem>
          </Select>
        }
      />
      <div className="debate-field">
        <Field label={t("dest.new.title")}>
          <Input value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
        </Field>
      </div>
      <div className="debate-field">
        <Field label={t("dest.new.body")}>
          <Textarea
            rows={4}
            value={body}
            maxLength={BODY_MAX}
            onChange={(event) => setBody(event.target.value)}
          />
        </Field>
      </div>
      <GroupActions>
        <Button variant="quiet" onClick={() => setOpened(false)}>
          {t("dest.new.close")}
        </Button>
        <Button type="submit" variant="primary" disabled={!ready} loading={propose.isPending}>
          {t("dest.new.send")}
        </Button>
      </GroupActions>
    </form>
  );
}
