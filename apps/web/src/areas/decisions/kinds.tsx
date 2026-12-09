// What each kind of item says about itself, as key-value rows under its identity: the evidence the person
// needs and the reason it stopped. In the queue that is all, and the reason opens the item's page; on the
// page, rows also lead to where it came from (the conversation, the process run, the debate, the desk
// conversation), and what a row can only hint at gets a group of its own below: the sectors at a debate's
// table, every page a promotion conflicts with. An approval's rows and evidence come from the approval itself
// (Approval.tsx).
import type { Approval, DecisionItem } from "@vanr/contract";
import { Group, Row, Tile } from "@vanr/ui";
import { Blocks } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useLookup, useMessages } from "../../i18n/react.tsx";
import { gateReasons } from "./Approval.tsx";
import type { KindView } from "./payload.ts";
import { type Processes, type Sectors, sectorTone } from "./shared.tsx";

/** The answers some kinds offer instead of free text. The value sent is the key. */
export const PRESETS = {
  cross_sector_debate: ["accept_synthesis", "uphold_objection"],
  premise_challenged: ["update_page", "keep_page"],
  wiki_promote_conflict: ["promote", "revise"],
  desk_handoff: ["taken"],
} as const;

/** A process step's gap or objection: the step goes on only on a yes, so the person approves or rejects. */
const STEP_PRESETS = ["approve", "reject"] as const;

type PresetKind = keyof typeof PRESETS;
export type Preset = (typeof PRESETS)[PresetKind][number] | (typeof STEP_PRESETS)[number];
const hasPresets = (kind: DecisionItem["kind"]): kind is PresetKind => Object.hasOwn(PRESETS, kind);
export const presetsOf = (item: Pick<DecisionItem, "kind" | "subjectKind">): readonly Preset[] | null =>
  item.subjectKind === "process_step" &&
  (item.kind === "knowledge_gap" || item.kind === "cross_sector_debate")
    ? STEP_PRESETS
    : hasPresets(item.kind)
      ? PRESETS[item.kind]
      : null;

/** A preset's button, named after what it does. */
export const presetAction = (preset: Preset) =>
  preset === "approve" ? "act.approve_step" : preset === "reject" ? "act.refuse" : (`act.${preset}` as const);

/** Writing a rule down applies to every kind a person answers, except handing a conversation back. */
export const capturesKnowledge = (kind: DecisionItem["kind"]) =>
  kind !== "action_approval" && kind !== "desk_handoff";

/** One key and its value. The value is cut to one line in the queue; on the item's page it wraps. */
function Fact({ title, value, link }: { title: string; value?: ReactNode; link?: ReactElement | undefined }) {
  const shown = value !== undefined && value !== null && value !== "";
  return (
    <Row
      kind="property"
      className="decision-fact"
      title={title}
      {...(shown && { value: <span className="decision-fact__value">{value}</span> })}
      {...(link !== undefined && { link })}
    />
  );
}

/** The process run an item waits in; the processes list when the item does not name its process. */
function processLink(workspaceId: string, item: DecisionItem): ReactElement | undefined {
  if (item.processRunId === null) return undefined;
  const processId = item.payload.processId;
  return typeof processId === "string" && processId !== "" ? (
    <AppLink route="processRun" params={{ workspaceId, processId, runId: item.processRunId }} />
  ) : (
    <AppLink route="processes" params={{ workspaceId }} />
  );
}

export function KindFacts({
  workspaceId,
  item,
  view,
  processes,
  approval,
  onPage,
}: {
  workspaceId: string;
  item: DecisionItem;
  view: KindView;
  processes: Processes;
  /** The approval behind an approval's item, once loaded. */
  approval: Approval | undefined;
  /** On the item's own page the reason links nowhere; in the queue it opens the page with the full evidence. */
  onPage: boolean;
}) {
  const t = useMessages("decisions");
  const control = useLookup("control");
  const page = onPage ? undefined : (
    <AppLink route="decision" params={{ workspaceId, decisionId: item.id }} />
  );
  // Where it came from is a way out of the page; in the queue the identity row already says it.
  const process =
    !onPage || item.processRunId === null ? null : (
      <Fact title={t("fact.process")} value={processes.nameOf(item)} link={processLink(workspaceId, item)} />
    );
  switch (view.kind) {
    case "action_approval": {
      const recipients = approval?.preview?.recipients ?? [];
      const reason = approval === undefined ? undefined : gateReasons(approval, control)[0];
      // An effect that cannot be undone is already the reason it stopped.
      const effect = approval?.gateReason === "irreversible" ? null : item.effect;
      return (
        <>
          {effect !== null && <Fact title={t("fact.effect")} value={t(`effect.${effect}`)} />}
          {recipients.length > 0 && <Fact title={t("approval.recipients")} value={recipients.join(", ")} />}
          {process}
          <Fact title={t("fact.why")} value={reason ?? (approval?.why || item.summary)} link={page} />
        </>
      );
    }
    case "knowledge_gap":
      return (
        <>
          <Fact
            title={t("fact.why")}
            value={view.gap === null ? item.summary : t(`gap.${view.gap}`)}
            link={page}
          />
          {view.gap !== null && item.summary !== "" && <Fact title={t("fact.detail")} value={item.summary} />}
          {onPage && view.channelId !== null && (
            <Fact
              title={t("link.channel")}
              link={<AppLink route="channel" params={{ workspaceId, channelId: view.channelId }} />}
            />
          )}
          {process}
        </>
      );
    case "process_ask":
      return (
        <>
          {process}
          <Fact
            title={t("fact.why")}
            value={
              view.attempt !== null && view.attempt > 1
                ? t("ask.retry", { attempt: view.attempt })
                : t("ask.body")
            }
            link={page}
          />
        </>
      );
    case "cross_sector_debate":
      return (
        <>
          {item.summary !== "" && <Fact title={t("debate.synthesis")} value={item.summary} />}
          <Fact title={t("debate.objection")} value={view.objection} link={page} />
          {!onPage ? null : item.subjectKind === "debate" && item.subjectId !== null ? (
            <Fact
              title={t("link.debate")}
              link={<AppLink route="debate" params={{ workspaceId, debateId: item.subjectId }} />}
            />
          ) : (
            process
          )}
        </>
      );
    case "premise_challenged":
      return (
        <Fact
          title={t("premise.title")}
          value={item.summary === "" ? t("premise.body") : item.summary}
          link={page}
        />
      );
    case "wiki_promote_conflict": {
      const [first, ...rest] = view.conflicts;
      return first === undefined ? (
        <Fact title={t("fact.why")} value={t("promote.hidden")} link={page} />
      ) : (
        <>
          <Fact
            title={t("fact.conflicts")}
            value={
              rest.length === 0
                ? first.title
                : t("fact.conflicts.more", { title: first.title, count: rest.length })
            }
          />
          <Fact title={t("fact.why")} value={first.reason} link={page} />
          {onPage && view.version !== null && <Fact title={t("fact.version")} value={String(view.version)} />}
        </>
      );
    }
    case "desk_handoff":
      return (
        <>
          <Fact
            title={t("fact.why")}
            value={item.summary === "" ? t("handoff.body") : item.summary}
            link={page}
          />
          {onPage && item.subjectKind === "desk_conversation" && item.subjectId !== null && (
            <Fact
              title={t("link.desk")}
              link={
                <AppLink route="deskConversation" params={{ workspaceId, conversationId: item.subjectId }} />
              }
            />
          )}
        </>
      );
  }
}

/** On the item's page: what its rows only hint at. Kinds whose rows say it all add nothing. */
export function KindEvidence({ view, sectors }: { view: KindView; sectors: Sectors }) {
  const t = useMessages("decisions");
  switch (view.kind) {
    case "cross_sector_debate":
      return view.sectors.length === 0 ? null : (
        <Group label={t("debate.sectors")}>
          {view.sectors.map((sectorId) => (
            <Row
              key={sectorId}
              leading={<Tile tone={sectorTone(sectorId)} icon={Blocks} size="sm" />}
              title={sectors.byId(sectorId)?.name ?? sectorId}
            />
          ))}
        </Group>
      );
    // The head names the first conflict: the group lists them all when there are more.
    case "wiki_promote_conflict":
      return view.conflicts.length < 2 ? null : (
        <Group label={t("promote.title")}>
          {view.conflicts.map((conflict) => (
            <Fact key={conflict.pageId} title={conflict.title} value={conflict.reason} />
          ))}
        </Group>
      );
    default:
      return null;
  }
}
