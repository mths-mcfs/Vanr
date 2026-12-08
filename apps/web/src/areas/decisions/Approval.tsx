// An agent's approval request as an item: the exact effect it would have, the run's evidence, and approve
// or reject. The approval keeps deciding: approving sends the hash of the effect shown here, so a changed
// effect is refused (409) instead of running something the person did not see. Only who decides for the
// agent sees the buttons.
import { useApiQuery } from "@vanr/client/react";
import type { Approval, DecisionItem } from "@vanr/contract";
import { Button, Callout, Field, Skeleton, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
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
      {a.runId !== null && <RunEvidence workspaceId={workspaceId} runId={a.runId} />}
      {a.status === "approved" && a.channelId !== null && a.runId !== null && (
        <RunReceipt workspaceId={workspaceId} channelId={a.channelId} threadId={a.threadId} runId={a.runId} />
      )}
      {isOpen(item) && a.status === "pending" && <ApprovalDecide approval={a} decide={decide} />}
    </>
  );
}

/** The effect the person approves, exactly: the text that goes out, where, and what it changes. */
function Effect({ approval }: { approval: Approval }) {
  const t = useMessages("decisions");
  const preview = approval.preview;
  return (
    <section className="decision-section" aria-label={t("approval.effect")}>
      <h2 className="decision-section__title">{t("approval.effect")}</h2>
      {approval.why !== "" && <p className="decision-section__text">{approval.why}</p>}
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
        {preview?.links !== undefined && preview.links.length > 0 && (
          <>
            <dt>{t("approval.links")}</dt>
            <dd>{preview.links.join(", ")}</dd>
          </>
        )}
      </dl>
      {preview?.body !== undefined && <pre className="decision-preview">{preview.body}</pre>}
      {preview?.diff !== undefined && (
        <pre className="decision-preview" data-kind="diff">
          {preview.diff}
        </pre>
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
        <Button variant="primary" loading={decide.pending} onClick={() => send("approve")}>
          {t("approval.approve")}
        </Button>
        <Button variant="danger" disabled={decide.pending} onClick={() => send("reject")}>
          {t("approval.reject")}
        </Button>
      </div>
    </section>
  );
}
