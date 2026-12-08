// An agent's approval request as an item: the exact effect it would have, the run's evidence, and approve
// or reject. The approval keeps deciding: approving sends the hash of the effect shown here, so a changed
// effect is refused (409) instead of running something the person did not see. Only who decides for the
// agent sees the buttons.
import { useApiQuery } from "@vanr/client/react";
import type { Approval, DecisionItem } from "@vanr/contract";
import { Button, Callout, Field, Skeleton, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { isMisleading } from "../control/format.ts";
import type { Decide } from "./decide.ts";
import { RunEvidence, RunReceipt } from "./Evidence.tsx";
import { isOpen, NOTE_MAX, resolveBody } from "./payload.ts";

export function ApprovalView({
  workspaceId,
  item,
  decide,
}: {
  workspaceId: string;
  item: DecisionItem;
  decide: Decide;
}) {
  const t = useMessages("decisions");
  const approvalId = item.approvalId ?? "";
  const approval = useApiQuery("getApproval", { workspaceId, approvalId }, { enabled: approvalId !== "" });
  if (approvalId === "") return null;
  if (approval.data === undefined)
    return approval.isError ? (
      <Callout tone="warning">{t("approval.failed")}</Callout>
    ) : (
      <Skeleton shape="block" />
    );
  const a = approval.data;
  return (
    <>
      <Effect approval={a} />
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
      {isOpen(item) && a.status === "pending" && <ApprovalDecide approval={a} decide={decide} />}
    </>
  );
}

/** Whether an approved action finished, is still running, or failed when it ran (A13). */
function ApprovalResult({ approval }: { approval: Approval }) {
  const control = useMessages("control");
  if (approval.result === null) return <p className="decision-section__text">{control("result.running")}</p>;
  if (approval.result.ok) return <p className="decision-section__text">{control("result.done")}</p>;
  return (
    <Callout tone="danger" role="alert">
      {approval.result.text === ""
        ? control("result.failed")
        : control("result.failedWith", { text: approval.result.text })}
    </Callout>
  );
}

/**
 * The effect the person approves, exactly: the text that goes out, where, and what it changes; and, while it
 * waits, every warning the approvals card gives (why the gate asks, the run's risk flags, what a command
 * deletes, a link whose text shows another address), in the card's own words.
 */
function Effect({ approval }: { approval: Approval }) {
  const t = useMessages("decisions");
  const control = useMessages("control");
  const preview = approval.preview;
  const body = preview?.body ?? approval.detail;
  const links = preview?.links ?? [];
  return (
    <section className="decision-section" aria-label={t("approval.effect")}>
      <h2 className="decision-section__title">{t("approval.effect")}</h2>
      {approval.why !== "" && <p className="decision-section__text">{approval.why}</p>}
      {approval.status === "pending" && <WhyGate approval={approval} />}
      <dl className="decision-facts">
        <dt>{t("approval.tool")}</dt>
        <dd>
          <code>{approval.tool}</code>
        </dd>
        {preview?.recipients !== undefined && preview.recipients.length > 0 && (
          <>
            <dt>{t("approval.recipients")}</dt>
            <dd>{preview.recipients.join(", ")}</dd>
          </>
        )}
        {links.length > 0 && (
          <>
            <dt>{t("approval.links")}</dt>
            <dd>
              <ul className="decision-links">
                {links.map((link) => (
                  <li key={link} data-misleading={isMisleading(link) || undefined}>
                    <code>{link}</code>
                    {isMisleading(link) && (
                      <span className="decision-links__warn" role="note">
                        {control("card.misleading")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {body !== "" && <pre className="decision-preview">{body}</pre>}
      {preview?.diff !== undefined && preview.diff !== "" && (
        <pre className="decision-preview" data-kind="diff">
          {preview.diff}
        </pre>
      )}
    </section>
  );
}

/** Why the agent's command asked, when a command policy did: `params.commandPolicy`. */
type CommandPolicyAsk = { why: string[]; deletes: string[]; opaque: string[] };
const commandPolicyOf = (params: Record<string, unknown>): CommandPolicyAsk | null => {
  const p = params.commandPolicy as Partial<CommandPolicyAsk> | undefined;
  return p !== undefined && Array.isArray(p.why)
    ? { why: p.why, deletes: p.deletes ?? [], opaque: p.opaque ?? [] }
    : null;
};

/** Why the request needs a person: the gate's reason or the command policy's, and the run's risk flags. */
function WhyGate({ approval }: { approval: Approval }) {
  const control = useMessages("control");
  const lookup = useLookup("control");
  const policy = commandPolicyOf(approval.params);
  const reasons = policy
    ? policy.why.flatMap((why) => {
        const text = lookup(`commandPolicy.${why}`, {
          what: (why === "delete" ? policy.deletes : policy.opaque).join(", "),
        });
        return text === undefined ? [] : [text];
      })
    : approval.gateReason === null
      ? []
      : [lookup(`gate.${approval.gateReason}`)].filter((text) => text !== undefined);
  if (reasons.length === 0 && approval.flags.length === 0) return null;
  return (
    <section className="decision-gate" aria-label={control("card.whyGate")}>
      <h3 className="decision-gate__title">{control("card.whyGate")}</h3>
      {reasons.map((reason) => (
        <p key={reason} className="decision-section__text">
          {reason}
        </p>
      ))}
      {approval.flags.length > 0 && (
        <ul className="decision-gate__flags">
          {approval.flags.map((flag) => (
            <li key={`${flag.flag}:${flag.source}`} data-flag={flag.flag}>
              {control("card.flag", { flag: control(`flag.${flag.flag}`), source: flag.source })}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ApprovalDecide({ approval, decide }: { approval: Approval; decide: Decide }) {
  const t = useMessages("decisions");
  const [note, setNote] = useState("");
  if (!approval.decidable) return <p className="decision-readonly">{t("approval.notYours")}</p>;
  const send = (choice: "approve" | "reject") =>
    decide.resolve(
      resolveBody({
        choice,
        note,
        // Only approving runs something: the hash pins what runs to what is shown here.
        payloadHash: choice === "approve" ? approval.payloadHash : null,
        precedent: null,
        wiki: null,
      }),
    );
  return (
    <section className="decision-answer" aria-label={t("answer.title")}>
      <Field label={t("answer.note")} hint={t("answer.note.hint")}>
        <Textarea value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
      </Field>
      <div className="decision-answer__actions">
        {/* What cannot be undone is approved with the danger button, as on the approvals card. */}
        <Button
          variant={approval.effect === "K3" ? "danger" : "primary"}
          loading={decide.pending}
          onClick={() => send("approve")}
        >
          {t("approval.approve")}
        </Button>
        <Button variant="secondary" disabled={decide.pending} onClick={() => send("reject")}>
          {t("approval.reject")}
        </Button>
      </div>
    </section>
  );
}
