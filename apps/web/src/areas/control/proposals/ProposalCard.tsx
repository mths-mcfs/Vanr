// A change the agent proposes to its instructions or to what the workspace remembers, as one group:
// what it changes and where, why, what it saw, the line diff from today's text, and for whoever the
// server lets decide, the decision in place: apply it (after editing the final text, if they want)
// or refuse it, which becomes a lesson. A proposal whose text changed since can only be refused. Once
// applied, whoever applied it, the agent's lead or an admin can undo it while the window is open (the
// server says so in `canUndo`), and redo it after.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { Proposal } from "@vanr/contract";
import { Button, Field, Group, GroupActions, IdentityRow, Row, Textarea } from "@vanr/ui";
import { PenLine } from "lucide-react";
import { useMemo, useState } from "react";
import { useLookup, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { lineDiff, trailText } from "../format.ts";
import { type Directory, Line, Passage, SourceTile, Trail, useOutcome } from "../shared.tsx";
import { ProposalEval } from "./ProposalEval.tsx";

/** The server's limit for the final text. */
const TEXT_MAX = 20_000;

function useTarget(proposal: Proposal, directory: Directory): string {
  const t = useMessages("control");
  const target = proposal.target;
  if (target.kind === "workspace_context") return t("target.workspace_context");
  if (target.kind === "workspace_memory") return t("target.workspace_memory", { path: target.path });
  return t("target.agent_prompt", { agent: directory.agentName(target.agentId) });
}

export function ProposalCard({
  workspaceId,
  proposal,
  directory,
}: {
  workspaceId: string;
  proposal: Proposal;
  directory: Directory;
}) {
  const t = useMessages("control");
  const lookup = useLookup("control");
  const ago = useRelativeTime();
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(proposal.after);
  const target = useTarget(proposal, directory);
  const diff = useMemo(
    () => lineDiff(proposal.before, editing ? text : proposal.after),
    [proposal.before, proposal.after, editing, text],
  );
  const changed = () => [
    { method: "listProposals" as const, args: { workspaceId } },
    ...(proposal.target.kind === "agent_prompt"
      ? [{ method: "getAgent" as const, args: { workspaceId, agentId: proposal.target.agentId } }]
      : [{ method: "getSettings" as const, args: { workspaceId } }]),
  ];
  const accept = useApiMutation("acceptProposal", { invalidates: changed });
  const reject = useApiMutation("rejectProposal", { invalidates: changed });
  const undo = useApiMutation("undoAction", { invalidates: changed });
  const redo = useApiMutation("redoAction", { invalidates: changed });
  const busy = accept.isPending || reject.isPending || undo.isPending || redo.isPending;
  const pending = proposal.status === "pending";
  const deciding = pending && proposal.decidable;

  /** A refused decision (stale or decided meanwhile) shows the list as it is now, without waiting a minute. */
  const refused = (error: unknown) => {
    outcome.failed(error);
    void queryClient.invalidateQueries({
      queryKey: prefixKey(client, { method: "listProposals", args: { workspaceId } }),
    });
  };
  const onAccept = () =>
    accept.mutate(
      { workspaceId, proposalId: proposal.id, body: editing ? { text } : {} },
      {
        onSuccess: () => {
          setEditing(false);
          outcome.done(t("toast.accepted"));
        },
        onError: refused,
      },
    );
  const onReject = () =>
    reject.mutate(
      { workspaceId, proposalId: proposal.id },
      { onSuccess: () => outcome.done(t("toast.proposalRejected")), onError: refused },
    );
  const onToggle = () => {
    if (proposal.actionId === null) return;
    const args = { workspaceId, actionId: proposal.actionId };
    if (proposal.undone)
      redo.mutate(args, { onSuccess: () => outcome.done(t("toast.redone")), onError: outcome.failed });
    else undo.mutate(args, { onSuccess: () => outcome.done(t("toast.undone")), onError: outcome.failed });
  };

  const status = t(`proposal.status.${proposal.status}`);
  // While it waits the trail comes before the decision, so the decision ends the group; a trail that
  // only says who proposed repeats the identity row.
  const trail = proposal.trail.length > (pending ? 1 : 0) && (
    <Trail
      label={t("proposal.trail")}
      entries={proposal.trail.map((entry) => ({ at: entry.at, text: trailText(entry, "proposal", lookup) }))}
    />
  );
  return (
    <Group role="article" aria-label={proposal.title} className="control-item" data-status={proposal.status}>
      <IdentityRow
        tile={<SourceTile agentId={proposal.agentId} icon={PenLine} />}
        name={proposal.title}
        nameAs="h3"
        description={t("proposal.from", { target, when: ago(proposal.createdAt) })}
        value={pending ? (proposal.stale ? t("proposal.status.stale") : undefined) : status}
      />
      {proposal.why !== "" && (
        <Row kind="property" className="control-fact" title={t("proposal.why")} value={proposal.why} />
      )}
      {proposal.evidence !== "" && (
        <Row
          kind="property"
          className="control-fact"
          title={t("proposal.evidence")}
          value={proposal.evidence}
        />
      )}
      <Passage label={t("proposal.diff")}>
        <pre className="control-exact control-diff">
          {diff.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one diff, rebuilt as a whole
            <span key={index} data-kind={line.kind === "same" ? undefined : line.kind}>
              {line.kind !== "same" && <span className="vr-visually-hidden">{t(`diff.${line.kind}`)} </span>}
              <span aria-hidden="true">{line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}</span>
              {line.text}
              {"\n"}
            </span>
          ))}
        </pre>
      </Passage>
      {pending && proposal.stale && <Line tone="decision">{t("proposal.stale")}</Line>}
      {/* The test cases run the saved proposal: while the final text is being edited they would not match it. */}
      {deciding && !editing && proposal.target.kind === "agent_prompt" && (
        <ProposalEval workspaceId={workspaceId} proposal={proposal} />
      )}
      {deciding && editing && !proposal.stale && (
        <div className="control-passage">
          <Field label={t("proposal.finalText")} hint={t("proposal.textHint", { max: TEXT_MAX })}>
            <Textarea
              rows={8}
              value={text}
              maxLength={TEXT_MAX}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
        </div>
      )}
      {pending && trail}
      {pending &&
        (proposal.decidable ? (
          <GroupActions>
            <Button variant="quiet" loading={reject.isPending} disabled={busy} onClick={onReject}>
              {t("proposal.reject")}
            </Button>
            {!proposal.stale && !editing && (
              <Button variant="quiet" disabled={busy} onClick={() => setEditing(true)}>
                {t("proposal.edit")}
              </Button>
            )}
            {!proposal.stale && (
              <Button
                variant="primary"
                loading={accept.isPending}
                disabled={busy || (editing && text.trim() === "")}
                onClick={onAccept}
              >
                {t(`proposal.accept.${proposal.target.kind}`)}
              </Button>
            )}
          </GroupActions>
        ) : (
          <Line>{t("proposal.waiting")}</Line>
        ))}
      {!pending && (
        <Line>{t("proposal.decidedBy", { status, name: directory.personName(proposal.decidedBy) })}</Line>
      )}
      {proposal.status === "accepted" && proposal.undone && <Line>{t("proposal.undone")}</Line>}
      {proposal.status === "accepted" && proposal.actionId !== null && proposal.canUndo && (
        <GroupActions>
          <Button
            variant="quiet"
            loading={undo.isPending || redo.isPending}
            disabled={busy}
            onClick={onToggle}
          >
            {proposal.undone ? t("proposal.redo") : t("proposal.undo")}
          </Button>
        </GroupActions>
      )}
      {!pending && trail}
    </Group>
  );
}
