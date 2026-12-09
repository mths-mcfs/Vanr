// One approval as one group: who asks and from where, the action written as what it does and how
// long is left; then what the person needs to decide (how far it reaches, to whom, the exact text,
// links with their real destination, the diff) and why it stopped; then the decision, made in place.
// "Always allow for 30 days" shows only when the server says what it would remember. Approving and
// editing send the hash of the version on screen, so a request that changed meanwhile is never
// approved blind. Once the approved action ran, the group shows the receipt of what it changed, with
// undo. The same group renders on the approvals page and, compact, inside a conversation.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Approval } from "@vanr/contract";
import { Button, Group, GroupActions, IdentityRow, Row, SwitchRow } from "@vanr/ui";
import { GitMerge, type LucideIcon, Rocket, Send, ShieldCheck, Trash2, Undo2, Upload } from "lucide-react";
import { useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useLocale, useLookup, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useSecondsUntil } from "../../../platform/clock.tsx";
import { useChannelSubscription } from "../../../realtime/react.tsx";
import { ReceiptRows } from "../actions/Receipt.tsx";
import {
  type Allowance,
  allowanceFor,
  approvalTitle,
  isMisleading,
  ruleText,
  timeLeft,
  trailText,
} from "../format.ts";
import { type Directory, Line, type Me, Passage, SourceTile, Trail, useOutcome } from "../shared.tsx";
import { EditDialog, RejectDialog } from "./Decide.tsx";

/** Refusals that mean the version on screen is no longer the one to decide. */
const STALE: ReadonlySet<string> = new Set([
  "approval.changed",
  "approval.already_resolved",
  "approval.gone",
]);

/** The glyph on the request's tile: what it lets the agent do. */
const GLYPH: Record<Allowance, LucideIcon> = {
  send: Send,
  ship: Rocket,
  revert: Undo2,
  merge: GitMerge,
  release: Upload,
  removal: Trash2,
  anything: ShieldCheck,
};

/** The exact text that runs, with its links, and the diff of what changes. */
function EffectPassages({ approval }: { approval: Approval }) {
  const t = useMessages("control");
  const preview = approval.preview;
  const body = preview?.body ?? approval.detail;
  const links = preview?.links ?? [];
  return (
    <>
      {(body !== "" || links.length > 0) && (
        <Passage label={t("card.exact")}>
          {body !== "" && <pre className="control-exact">{body}</pre>}
          {links.length > 0 && (
            <ul className="control-links" aria-label={t("card.links")}>
              {links.map((link) => (
                <li key={link} data-misleading={isMisleading(link) || undefined}>
                  <code>{link}</code>
                  {isMisleading(link) && <span className="control-links__warn">{t("card.misleading")}</span>}
                </li>
              ))}
            </ul>
          )}
        </Passage>
      )}
      {preview?.diff !== undefined && preview.diff !== "" && (
        <Passage label={t("card.diff")}>
          <pre className="control-exact control-diff">
            {preview.diff.split("\n").map((line, index) => (
              <span
                // The diff's lines have no identity of their own: the same text can repeat.
                // biome-ignore lint/suspicious/noArrayIndexKey: lines of one fixed text, never reordered
                key={index}
                data-kind={line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : undefined}
              >
                {line}
                {"\n"}
              </span>
            ))}
          </pre>
        </Passage>
      )}
    </>
  );
}

/** Why the agent's command approval asked, when it did: `params.commandPolicy`. */
type CommandPolicyAsk = { why: string[]; deletes: string[]; opaque: string[] };
const commandPolicyOf = (params: Record<string, unknown>): CommandPolicyAsk | null => {
  const p = params.commandPolicy as Partial<CommandPolicyAsk> | undefined;
  return p !== undefined && Array.isArray(p.why)
    ? { why: p.why, deletes: p.deletes ?? [], opaque: p.opaque ?? [] }
    : null;
};

/** Why it stopped for a person: the gate's reason, or the command reader's, and the run's risk flags. */
function WhyStopped({ approval }: { approval: Approval }) {
  const t = useMessages("control");
  const lookup = useLookup("control");
  const policy = commandPolicyOf(approval.params);
  const reasons = policy
    ? policy.why.flatMap((why) => {
        const text = lookup(`commandPolicy.${why}`, {
          what: (why === "delete" ? policy.deletes : policy.opaque).join(", "),
        });
        return text === undefined ? [] : [text];
      })
    : [approval.gateReason === null ? undefined : lookup(`gate.${approval.gateReason}`)].filter(
        (text) => text !== undefined,
      );
  return (
    <>
      {reasons.length > 0 && (
        <Row kind="property" className="control-fact" title={t("card.whyGate")} value={reasons.join(" ")} />
      )}
      {approval.flags.map((flag) => (
        <Row
          key={`${flag.flag}:${flag.source}`}
          kind="property"
          className="control-fact"
          title={t(`flag.${flag.flag}`)}
          value={flag.source}
        />
      ))}
    </>
  );
}

export function ApprovalCard({
  workspaceId,
  approval,
  me,
  directory,
  readableChannels,
}: {
  workspaceId: string;
  approval: Approval;
  me: Me;
  directory: Directory;
  /** The channels the person can read: the conversation link and the receipt need one of these. */
  readableChannels: ReadonlySet<string>;
}) {
  const t = useMessages("control");
  const lookup = useLookup("control");
  const { locale } = useLocale();
  const ago = useRelativeTime();
  const outcome = useOutcome();
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  // The version the edit started from: its fields and its hash go together, so a request that changed while
  // the dialog was open is refused by the server instead of approved with fields the person never saw.
  const [editing, setEditing] = useState<Approval | null>(null);
  // The rule the person switched "always allow" on for: a request whose rule changed since asks again.
  const [remember, setRemember] = useState<string | null>(null);
  const sectorId = approval.sectorId ?? null;
  const sectors = useApiQuery("listSectors", { workspaceId }, { enabled: sectorId !== null });
  const sector = sectorId === null ? undefined : sectors.data?.find((each) => each.id === sectorId);
  const title = approvalTitle(approval, lookup);
  const expiresAt = Date.parse(approval.expiresAt);
  const secondsLeft = useSecondsUntil(approval.status === "pending" ? expiresAt : undefined);
  // Past its deadline the server expires it: the decision is no longer offered while that lands.
  const lapsed = approval.status === "pending" && secondsLeft === 0;
  const pending = approval.status === "pending" && !lapsed;
  const deciding = pending && approval.decidable;
  const readable = approval.channelId !== null && readableChannels.has(approval.channelId);
  // Following the conversation brings the card's events (and the receipt's) to people who don't decide.
  useChannelSubscription(readable ? (approval.channelId ?? undefined) : undefined);

  const changed = (remembered: boolean) => [
    { method: "listApprovals" as const, args: { workspaceId } },
    { method: "getApproval" as const, args: { workspaceId, approvalId: approval.id } },
    { method: "getOverview" as const, args: { workspaceId } },
    ...(remembered ? [{ method: "listApprovalRules" as const, args: { workspaceId } }] : []),
  ];
  const approve = useApiMutation("approveApproval", {
    invalidates: (args) => changed(args.body?.remember === true),
  });
  const edit = useApiMutation("editApproval", {
    invalidates: (args) => changed(args.body?.remember === true),
  });
  const reject = useApiMutation("rejectApproval", { invalidates: () => changed(false) });
  const busy = approve.isPending || edit.isPending || reject.isPending;
  // "Remember" goes with the decision only while its switch is on screen and on for the rule it shows.
  const remembering = remember !== null && remember === approval.rememberLabel;
  /** A refused decision shows the request as it is now, to look at again; nothing is sent again. */
  const failed = (error: unknown) => {
    outcome.failed(error);
    for (const method of ["listApprovals", "getApproval"] as const)
      void queryClient.invalidateQueries({ queryKey: prefixKey(client, { method, args: { workspaceId } }) });
  };

  const onApprove = () =>
    approve.mutate(
      {
        workspaceId,
        approvalId: approval.id,
        body: {
          ...(approval.payloadHash !== null && { payloadHash: approval.payloadHash }),
          remember: remembering,
        },
      },
      {
        onError: failed,
        onSuccess: () => outcome.done(t(remembering ? "toast.remembered" : "toast.approved")),
      },
    );
  // An edited request is approved once and never remembered: the rule the switch showed was the unedited
  // request's, and the edit can change what it would cover (another recipient, another address).
  const onEdit = (from: Approval, input: Record<string, unknown>) =>
    edit.mutate(
      { workspaceId, approvalId: approval.id, body: { input, payloadHash: from.payloadHash ?? "" } },
      {
        onError: (error) => {
          // A request that changed or was decided meanwhile takes the dialog with it; any other refusal (an
          // edit the gate blocks) keeps the person's edit open to change.
          if (isApiError(error) && STALE.has(error.rawCode)) setEditing(null);
          failed(error);
        },
        onSuccess: () => {
          setEditing(null);
          outcome.done(t("toast.approved"));
        },
      },
    );
  const onReject = (reason: string | undefined) =>
    reject.mutate(
      { workspaceId, approvalId: approval.id, body: reason === undefined ? {} : { reason } },
      {
        onError: failed,
        onSuccess: () => {
          setRejecting(false);
          outcome.done(t("toast.rejected"));
        },
      },
    );

  const status = t(`status.${lapsed ? "expired" : approval.status}`);
  const decider = directory.personName(approval.deciderUserId);
  const when = ago(approval.createdAt);
  const recipients = approval.preview?.recipients ?? [];
  // The way back to the conversation and the trail; while it waits they come before the decision, so
  // the decision ends the group. A trail that only says who asked repeats the identity row.
  const tail = (
    <>
      {readable && approval.channelId !== null && (
        <ConversationRow workspaceId={workspaceId} approval={approval} />
      )}
      {approval.trail.length > (pending ? 1 : 0) && (
        <Trail
          label={t("card.trail")}
          entries={approval.trail.map((entry) => ({
            at: entry.at,
            text: trailText(entry, "approval", lookup),
          }))}
        />
      )}
    </>
  );
  return (
    <Group role="article" aria-label={title} className="control-item" data-status={approval.status}>
      <IdentityRow
        tile={
          <SourceTile
            agentId={approval.agentId}
            sectorId={sector?.id}
            icon={GLYPH[allowanceFor(approval.tool)]}
          />
        }
        name={title}
        nameAs="h3"
        description={
          sector === undefined
            ? t("card.fromAgent", { agent: directory.agentName(approval.agentId), when })
            : t("card.fromSector", { sector: sector.name, when })
        }
        value={
          pending
            ? t("card.timeLeft", {
                time: timeLeft(approval.expiresAt, expiresAt - secondsLeft * 1000, locale),
              })
            : status
        }
        valueTone={deciding ? "decision" : "muted"}
      />
      {approval.effect !== null && (
        <Row
          kind="property"
          className="control-fact"
          title={t("card.reach")}
          value={t(`effect.${approval.effect}`)}
          valueTone={approval.effect === "K3" ? "strong" : "muted"}
        />
      )}
      {recipients.length > 0 && (
        <Row kind="property" className="control-fact" title={t("card.to")} value={recipients.join(", ")} />
      )}
      <EffectPassages approval={approval} />
      {approval.why !== "" && (
        <Row kind="property" className="control-fact" title={t("card.why")} value={approval.why} />
      )}
      {pending && <WhyStopped approval={approval} />}
      {approval.edited && <Line>{t("card.edited")}</Line>}
      {deciding && approval.rememberLabel !== null && (
        <SwitchRow
          title={t("remember.label")}
          // The rule's scope, unless it is just what the title already names.
          detail={
            title.includes(approval.rememberLabel)
              ? undefined
              : ruleText(approval.tool, approval.rememberLabel, lookup)
          }
          checked={remembering}
          disabled={busy}
          onCheckedChange={(next) => setRemember(next ? approval.rememberLabel : null)}
        />
      )}
      {pending && tail}
      {pending &&
        (approval.decidable ? (
          <GroupActions>
            <Button variant="quiet" disabled={busy} onClick={() => setRejecting(true)}>
              {t("action.reject")}
            </Button>
            {approval.editable.length > 0 && approval.input !== null && (
              <Button variant="quiet" disabled={busy} onClick={() => setEditing(approval)}>
                {t("action.edit")}
              </Button>
            )}
            <Button variant="primary" loading={approve.isPending} disabled={busy} onClick={onApprove}>
              {t(`allow.${allowanceFor(approval.tool)}`)}
            </Button>
          </GroupActions>
        ) : (
          <Line>
            {directory.isMember(approval.ownerUserId)
              ? t("card.waitingFor", { name: directory.personName(approval.ownerUserId) })
              : t("card.waitingAdmin")}
          </Line>
        ))}
      {(approval.status === "approved" || approval.status === "rejected") && (
        <Line tone={approval.result?.ok === false ? "danger" : undefined}>
          <span>
            {approval.reason !== null && approval.reason !== ""
              ? t("card.decidedByReason", { status, name: decider, reason: approval.reason })
              : t("card.decidedBy", { status, name: decider })}
          </span>
          {approval.status === "approved" && (
            <>
              {" "}
              <Result approval={approval} />
            </>
          )}
        </Line>
      )}
      {(approval.status === "expired" || lapsed) && <Line>{t("card.expired")}</Line>}
      {approval.status === "canceled" && <Line>{t("card.canceled")}</Line>}
      {approval.status === "approved" &&
        approval.appliedAt !== null &&
        readable &&
        approval.channelId !== null && (
          <RunReceipt
            workspaceId={workspaceId}
            channelId={approval.channelId}
            threadId={approval.threadId}
            runId={approval.runId}
            me={me}
            directory={directory}
          />
        )}
      {!pending && tail}
      {/* A request someone else decided, or that ran out of time, takes its open dialog with it. */}
      {deciding && rejecting && (
        <RejectDialog busy={reject.isPending} onReject={onReject} onClose={() => setRejecting(false)} />
      )}
      {deciding && editing !== null && (
        <EditDialog
          approval={editing}
          remembering={remembering}
          busy={edit.isPending}
          onSave={(input) => onEdit(editing, input)}
          onClose={() => setEditing(null)}
        />
      )}
    </Group>
  );
}

/** What came of an approved request, after who approved it on the same line. */
function Result({ approval }: { approval: Approval }) {
  const t = useMessages("control");
  if (approval.result === null) return <span>{t("result.running")}</span>;
  // A success's text is the tool's answer to the model (English, with ids); a failure's is its reason.
  if (approval.result.ok) return <span>{t("result.done")}</span>;
  return (
    <span>
      {approval.result.text === ""
        ? t("result.failed")
        : t("result.failedWith", { text: approval.result.text })}
    </span>
  );
}

function ConversationRow({ workspaceId, approval }: { workspaceId: string; approval: Approval }) {
  const t = useMessages("control");
  const link =
    approval.threadId !== null ? (
      <AppLink route="thread" params={{ workspaceId, threadId: approval.threadId }} />
    ) : (
      <AppLink route="channel" params={{ workspaceId, channelId: approval.channelId ?? "" }} />
    );
  return <Row kind="property" title={t("card.conversation")} link={link} />;
}

/** What the approved run changed: its answer carries the receipt, found by the run. */
function RunReceipt({
  workspaceId,
  channelId,
  threadId,
  runId,
  me,
  directory,
}: {
  workspaceId: string;
  channelId: string;
  threadId: string | null;
  runId: string | null;
  me: Me;
  directory: Directory;
}) {
  const messages = useApiQuery(
    "listChannelMessages",
    { workspaceId, channelId, query: threadId === null ? {} : { threadId } },
    { enabled: runId !== null },
  );
  const answer = messages.data?.find((message) => message.runId === runId && message.actions.length > 0);
  if (answer === undefined) return null;
  return <ReceiptRows workspaceId={workspaceId} message={answer} me={me} directory={directory} />;
}
