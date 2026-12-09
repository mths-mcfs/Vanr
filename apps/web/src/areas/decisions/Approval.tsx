// An agent's approval request as an item: approve or refuse it in place, and on its page the exact effect it
// would have and the run's evidence. The approval keeps deciding: approving sends the hash of the effect the
// person saw, so a changed effect is refused (409) instead of running something they did not see. Only who
// decides for the agent gets the buttons.
import { useApiQuery } from "@vanr/client/react";
import type { Approval, DecisionItem } from "@vanr/contract";
import { Button, Field, Group, GroupActions, Row, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { isMisleading } from "../control/format.ts";
import type { Decide } from "./decide.ts";
import { RunEvidence, RunReceipt } from "./Evidence.tsx";
import { isOpen, NOTE_MAX, resolveBody } from "./payload.ts";

/** The approval behind an approval's item; nothing for any other kind. */
export function useApproval(workspaceId: string, item: Pick<DecisionItem, "approvalId">) {
  const approvalId = item.approvalId ?? "";
  return useApiQuery("getApproval", { workspaceId, approvalId }, { enabled: approvalId !== "" });
}

export type ApprovalQuery = ReturnType<typeof useApproval>;

/** Why the agent's command asked, when a command policy did: `params.commandPolicy`. */
type CommandPolicyAsk = { why: string[]; deletes: string[]; opaque: string[] };
const commandPolicyOf = (params: Record<string, unknown>): CommandPolicyAsk | null => {
  const p = params.commandPolicy as Partial<CommandPolicyAsk> | undefined;
  return p !== undefined && Array.isArray(p.why)
    ? { why: p.why, deletes: p.deletes ?? [], opaque: p.opaque ?? [] }
    : null;
};

/** Why the request needs a person, in the approvals card's words: the command policy's reasons, or the gate's. */
export function gateReasons(
  approval: Approval,
  lookup: (key: string, params?: Record<string, string>) => string | undefined,
): string[] {
  const policy = commandPolicyOf(approval.params);
  if (policy !== null)
    return policy.why.flatMap((why) => {
      const text = lookup(`commandPolicy.${why}`, {
        what: (why === "delete" ? policy.deletes : policy.opaque).join(", "),
      });
      return text === undefined ? [] : [text];
    });
  if (approval.gateReason === null) return [];
  const text = lookup(`gate.${approval.gateReason}`);
  return text === undefined ? [] : [text];
}

/** What approving is called: after what the tool does, when the tool is one people know by name. */
function useApproveLabel(): (approval: Approval) => string {
  const t = useMessages("decisions");
  const lookup = useLookup("decisions");
  return (approval) => lookup(`act.approve.${approval.tool}`) ?? t("act.approve");
}

/** Approving or refusing, with the note when there is one. Only approving sends the hash of what runs. */
const sendFor = (approval: Approval, decide: Decide, note: string) => (choice: "approve" | "reject") =>
  decide.resolve(
    resolveBody({
      choice,
      note,
      payloadHash: choice === "approve" ? approval.payloadHash : null,
      precedent: null,
      wiki: null,
    }),
  );

/** The buttons, refuse then approve. What cannot be undone is approved with the danger button. */
function ApprovalButtons({ approval, decide, note }: { approval: Approval; decide: Decide; note: string }) {
  const t = useMessages("decisions");
  const approveLabel = useApproveLabel();
  const send = sendFor(approval, decide, note);
  return (
    <GroupActions>
      <Button variant="quiet" disabled={decide.pending} onClick={() => send("reject")}>
        {t("act.refuse")}
      </Button>
      <Button
        variant={approval.effect === "K3" ? "danger" : "primary"}
        loading={decide.pending}
        onClick={() => send("approve")}
      >
        {approveLabel(approval)}
      </Button>
    </GroupActions>
  );
}

/** In the queue: the decision in place, or why the person can't take it. */
export function ApprovalQuick({
  item,
  approval,
  decide,
}: {
  item: DecisionItem;
  approval: ApprovalQuery;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const a = approval.data;
  if (!isOpen(item)) return null;
  if (a === undefined)
    return approval.isError ? <p className="decision-note">{t("approval.failed")}</p> : null;
  if (a.status !== "pending") return null;
  if (!a.decidable) return <p className="decision-note">{t("approval.notYours")}</p>;
  return <ApprovalButtons approval={a} decide={decide} note="" />;
}

/** On the item's page: the effect, the run's evidence and receipt, and the decision with a note. */
export function ApprovalPage({
  workspaceId,
  item,
  approval,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  approval: ApprovalQuery;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const a = approval.data;
  if (item.approvalId === null) return null;
  if (a === undefined)
    return approval.isError ? (
      <Group>
        <p className="decision-note">{t("approval.failed")}</p>
      </Group>
    ) : null;
  return (
    <>
      <Effect approval={a} />
      {a.status === "pending" && <WhyGate approval={a} />}
      {a.status === "approved" && <ApprovalResult approval={a} />}
      {a.runId !== null && <RunEvidence workspaceId={workspaceId} runId={a.runId} />}
      {a.status === "approved" && a.channelId !== null && a.runId !== null && (
        <RunReceipt
          workspaceId={workspaceId}
          channelId={a.channelId}
          threadId={a.threadId}
          runId={a.runId}
          onSubscribed={() => void approval.refetch()}
        />
      )}
      {isOpen(item) && a.status === "pending" && <ApprovalAnswer approval={a} decide={decide} />}
    </>
  );
}

/** Whether an approved action finished, is still running, or failed when it ran (A13). */
function ApprovalResult({ approval }: { approval: Approval }) {
  const control = useMessages("control");
  const failed = approval.result !== null && !approval.result.ok;
  const text =
    approval.result === null
      ? control("result.running")
      : approval.result.ok
        ? control("result.done")
        : approval.result.text === ""
          ? control("result.failed")
          : control("result.failedWith", { text: approval.result.text });
  return (
    <Group>
      <p
        className="decision-note"
        data-tone={failed ? "danger" : undefined}
        role={failed ? "alert" : undefined}
      >
        {text}
      </p>
    </Group>
  );
}

/** The effect the person approves, exactly: what the agent asked for, where it goes, and the text that goes out. */
function Effect({ approval }: { approval: Approval }) {
  const t = useMessages("decisions");
  const control = useMessages("control");
  const preview = approval.preview;
  const body = preview?.body ?? approval.detail;
  const links = preview?.links ?? [];
  return (
    <Group label={t("approval.effect")} list={false}>
      {approval.why !== "" && <p className="decision-note">{approval.why}</p>}
      <Row kind="property" title={t("approval.tool")} value={<code>{approval.tool}</code>} />
      {preview?.recipients !== undefined && preview.recipients.length > 0 && (
        <Row kind="property" title={t("approval.recipients")} value={preview.recipients.join(", ")} />
      )}
      {links.map((link) => (
        <div key={link} className="decision-link" data-misleading={isMisleading(link) || undefined}>
          <code>{link}</code>
          {isMisleading(link) && (
            <span className="decision-link__warn" role="note">
              {control("card.misleading")}
            </span>
          )}
        </div>
      ))}
      {body !== "" && <pre className="decision-preview">{body}</pre>}
      {preview?.diff !== undefined && preview.diff !== "" && (
        <pre className="decision-preview" data-kind="diff">
          {preview.diff}
        </pre>
      )}
    </Group>
  );
}

/** Why the request needs a person: the gate's reason or the command policy's, and the run's risk flags. */
function WhyGate({ approval }: { approval: Approval }) {
  const control = useMessages("control");
  const lookup = useLookup("control");
  const reasons = gateReasons(approval, lookup);
  if (reasons.length === 0 && approval.flags.length === 0) return null;
  return (
    <Group label={control("card.whyGate")} list={false}>
      {reasons.map((reason) => (
        <p key={reason} className="decision-note">
          {reason}
        </p>
      ))}
      {approval.flags.map((flag) => (
        <p key={`${flag.flag}:${flag.source}`} className="decision-note" data-flag={flag.flag}>
          {control("card.flag", { flag: control(`flag.${flag.flag}`), source: flag.source })}
        </p>
      ))}
    </Group>
  );
}

function ApprovalAnswer({ approval, decide }: { approval: Approval; decide: Decide }) {
  const t = useMessages("decisions");
  const [note, setNote] = useState("");
  if (!approval.decidable)
    return (
      <Group label={t("answer.title")}>
        <p className="decision-note">{t("approval.notYours")}</p>
      </Group>
    );
  return (
    <Group label={t("answer.title")} list={false}>
      <div className="decision-form">
        <Field label={t("answer.note")} hint={t("answer.note.hint")}>
          <Textarea value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
        </Field>
      </div>
      <ApprovalButtons approval={approval} decide={decide} note={note} />
    </Group>
  );
}
