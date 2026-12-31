import type { ArgsOf } from "@vanr/client";
import type {
  DecisionBrief,
  DecisionBriefEvidence,
  DecisionBriefOption,
  DecisionItem,
  DecisionKind,
  DeskDecisionActions,
  WikiDocKind,
} from "@vanr/contract";

export const DECISION_KINDS = [
  "action_approval",
  "knowledge_gap",
  "process_ask",
  "cross_sector_debate",
  "premise_challenged",
  "wiki_promote_conflict",
  "desk_handoff",
] as const satisfies readonly DecisionKind[];

// The contract adding a kind must add it here: this line stops compiling until it does.
type Missing = Exclude<DecisionKind, (typeof DECISION_KINDS)[number]>;
const _everyKind: Missing extends never ? true : Missing = true;
void _everyKind;

export const isDecisionKind = (value: unknown): value is DecisionKind =>
  DECISION_KINDS.some((kind) => kind === value);

export const CHOICE_MAX = 200;
export const NOTE_MAX = 2_000;
export const PRECEDENT_MAX = 4_000;
export const PATH_MAX = 300;
export const TITLE_MAX = 300;
export const REPLY_MAX = 16_000;
export const BASE_SUMMARY_MAX = 1_000;

export const isDeskDecisionItem = (item: Pick<DecisionItem, "kind" | "subjectKind">): boolean =>
  (item.kind === "desk_handoff" || item.kind === "knowledge_gap") && item.subjectKind === "desk_conversation";

export const isDeskEffectApprovalItem = (
  item: Pick<DecisionItem, "kind" | "subjectKind" | "payload">,
): boolean =>
  isDeskDecisionItem(item) &&
  item.payload.tool === "desk.send_message" &&
  typeof item.payload.payloadHash === "string" &&
  item.payload.payloadHash !== "";

export type DeskEffectAttachmentPreview = {
  kind: string;
  name: string | null;
  mimeType: string | null;
  url: string | null;
  size: number | null;
};

export type DeskEffectApprovalView = {
  payloadHash: string;
  destination: string | null;
  reason: string | null;
  previewBody: string | null;
  body: string;
  attachments: DeskEffectAttachmentPreview[];
  recipients: string[];
};

export type KindView =
  | { kind: "action_approval"; tool: string | null; agentId: string | null }
  | { kind: "knowledge_gap"; gap: "gap_criterion" | "gap_evidence" | null; channelId: string | null }
  | {
      kind: "process_ask";
      stepId: string | null;
      attempt: number | null;
      options: string[];
      allowFreeText: boolean;
    }
  | { kind: "cross_sector_debate"; objection: string; sectors: string[] }
  | { kind: "premise_challenged"; watcherId: string | null }
  | {
      kind: "wiki_promote_conflict";
      version: number | null;
      conflicts: { pageId: string; title: string; reason: string }[];
    }
  | { kind: "desk_handoff"; bridgeId: string | null; effectApproval?: DeskEffectApprovalView };

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === "string" && each !== "") : [];

export type IncidentGroupView = {
  errorCode: string;
  resource: string;
  occurrenceCount: number;
  affectedRunIds: string[];
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  bulkRetryAllowed: boolean;
};

export const MAX_BATCH_SELECTION = 50;

export type BatchIneligibleReason =
  | "k3"
  | "browser_intervention"
  | "effect_unknown"
  | "approval_hash_required"
  | "heterogeneous"
  | "limit_reached";

export function readIncidentGroup(item: Pick<DecisionItem, "payload">): IncidentGroupView | null {
  const raw = item.payload.incidentGroup;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const errorCode = text(row.errorCode);
  const resource = text(row.resource);
  const occurrenceCount = count(row.occurrenceCount);
  if (errorCode === null || resource === null || occurrenceCount === null) return null;
  return {
    errorCode,
    resource,
    occurrenceCount,
    affectedRunIds: texts(row.affectedRunIds),
    firstSeenAt: text(row.firstSeenAt),
    lastSeenAt: text(row.lastSeenAt),
    bulkRetryAllowed: row.bulkRetryAllowed !== false && errorCode !== "process.effect_unknown",
  };
}

export function batchIneligibleReason(
  item: Pick<DecisionItem, "effect" | "kind" | "subjectKind" | "payload">,
): Exclude<BatchIneligibleReason, "heterogeneous" | "limit_reached"> | null {
  if (item.effect === "K3") return "k3";
  const tool = text(item.payload.tool);
  if (
    item.subjectKind === "browser_intervention" ||
    item.payload.browserIntervention ||
    text(item.payload.profileId) !== null ||
    tool?.startsWith("browser_")
  )
    return "browser_intervention";
  const incident = readIncidentGroup(item);
  if (
    item.payload.errorCode === "process.effect_unknown" ||
    item.payload.bulkRetryAllowed === false ||
    (incident !== null && (!incident.bulkRetryAllowed || incident.errorCode === "process.effect_unknown"))
  )
    return "effect_unknown";
  if (
    item.kind === "action_approval" ||
    isDeskEffectApprovalItem(item) ||
    text(item.payload.payloadHash) !== null
  )
    return "approval_hash_required";
  return null;
}

const isStepCheckItem = (item: Pick<DecisionItem, "kind" | "subjectKind">) =>
  item.subjectKind === "process_step" &&
  (item.kind === "knowledge_gap" || item.kind === "cross_sector_debate");

export function batchCompatibilityKey(
  item: Pick<DecisionItem, "kind" | "sectorId" | "subjectKind" | "payload">,
  isAdmin: boolean,
): string {
  const view = item.kind === "process_ask" ? readPayload(item) : null;
  const stepCheck = isStepCheckItem(item);
  const deskEffect = isDeskEffectApprovalItem(item);
  const opts =
    stepCheck || deskEffect
      ? ["approve", "reject"]
      : view?.kind === "process_ask" && view.options.length > 0 && !view.allowFreeText
        ? [...new Set(view.options.map((each) => each.trim()))].sort()
        : null;
  return JSON.stringify([
    item.kind,
    isAdmin ? null : item.sectorId,
    item.subjectKind === "process_failure_group",
    stepCheck,
    deskEffect,
    opts,
  ]);
}

export function readPayload(item: Pick<DecisionItem, "kind" | "payload">): KindView {
  const p = item.payload;
  switch (item.kind) {
    case "action_approval":
      return { kind: item.kind, tool: text(p.tool), agentId: text(p.agentId) };
    case "knowledge_gap":
      return {
        kind: item.kind,
        gap: p.gap === "gap_criterion" || p.gap === "gap_evidence" ? p.gap : null,
        channelId: text(p.channelId),
      };
    case "process_ask":
      return {
        kind: item.kind,
        stepId: text(p.stepId),
        attempt: count(p.attempt),
        options: texts(p.options),
        allowFreeText: p.allowFreeText === true,
      };
    case "cross_sector_debate":
      return { kind: item.kind, objection: text(p.objection) ?? "", sectors: texts(p.sectors) };
    case "premise_challenged":
      return { kind: item.kind, watcherId: text(p.watcherId) };
    case "wiki_promote_conflict": {
      const conflicts = Array.isArray(p.conflicts) ? p.conflicts : [];
      return {
        kind: item.kind,
        version: count(p.version),
        conflicts: conflicts.flatMap((each) => {
          if (typeof each !== "object" || each === null) return [];
          const row = each as Record<string, unknown>;
          const pageId = text(row.pageId);
          return pageId === null
            ? []
            : [{ pageId, title: text(row.title) ?? pageId, reason: text(row.reason) ?? "" }];
        }),
      };
    }
    case "desk_handoff": {
      const payloadHash = p.tool === "desk.send_message" ? text(p.payloadHash) : null;
      if (payloadHash === null) return { kind: item.kind, bridgeId: text(p.bridgeId) };
      const preview =
        typeof p.preview === "object" && p.preview !== null && !Array.isArray(p.preview)
          ? (p.preview as Record<string, unknown>)
          : null;
      const previewBody = preview ? text(preview.body) : null;
      const attachments: DeskEffectAttachmentPreview[] = (
        Array.isArray(p.attachments) ? p.attachments : []
      ).flatMap((each) => {
        if (typeof each !== "object" || each === null || Array.isArray(each)) return [];
        const row = each as Record<string, unknown>;
        const kind = text(row.kind);
        return kind === null
          ? []
          : [
              {
                kind,
                name: text(row.name),
                mimeType: text(row.mimeType),
                url: text(row.url),
                size: count(row.size),
              },
            ];
      });
      return {
        kind: item.kind,
        bridgeId: text(p.bridgeId),
        effectApproval: {
          payloadHash,
          destination: text(p.destination),
          reason: text(p.reason),
          previewBody,
          body: text(p.body) ?? previewBody ?? "",
          attachments,
          recipients: preview ? texts(preview.recipients) : [],
        },
      };
    }
  }
}

export const isOpen = (item: Pick<DecisionItem, "status">) => item.status === "pending";

export function answerFits(view: KindView, choice: string): boolean {
  const answer = choice.trim();
  if (answer === "" || [...answer].length > CHOICE_MAX) return false;
  if (view.kind === "desk_handoff" && view.effectApproval !== undefined) {
    return answer === "approve" || answer === "reject";
  }
  if (view.kind !== "process_ask" || view.options.length === 0 || view.allowFreeText) return true;
  return view.options.includes(answer);
}

export type PrecedentKind = "decision" | "fact" | "lesson" | "preference";
export const PRECEDENT_KINDS = ["decision", "fact", "lesson", "preference"] as const;
export const DOC_KINDS = ["doc", "policy", "faq_external"] as const satisfies readonly WikiDocKind[];

export type PrecedentDraft = {
  text: string;
  kind: PrecedentKind;
  path: string;
  scope: "sector" | "process";
};

export type WikiDraft = {
  pageId: string | null;
  title: string;
  body: string;
  docKind: WikiDocKind;
  version: number | null;
};

export type ResolveBody = ArgsOf<"resolveDecision">["body"];

export function resolveBody(input: {
  choice: string;
  note: string;
  payloadHash: string | null;
  precedent: PrecedentDraft | null;
  wiki: WikiDraft | null;
  desk?: DeskDecisionActions | null;
}): ResolveBody {
  const note = input.note.trim();
  const body: ResolveBody = { choice: input.choice.trim() };
  if (note !== "") body.note = note;
  if (input.payloadHash !== null) body.payloadHash = input.payloadHash;
  if (input.precedent !== null) {
    const path = input.precedent.path.trim();
    body.precedent = {
      text: input.precedent.text.trim(),
      kind: input.precedent.kind,
      path: path === "" ? null : path,
      scope: input.precedent.scope,
    };
  }
  if (input.wiki !== null) {
    body.wiki = {
      pageId: input.wiki.pageId,
      title: input.wiki.title.trim(),
      body: input.wiki.body,
      docKind: input.wiki.docKind,
      ...(input.wiki.pageId !== null && input.wiki.version !== null && { version: input.wiki.version }),
    };
  }
  if (input.desk != null) body.desk = input.desk;
  return body;
}

export function captureProblem(
  precedent: PrecedentDraft | null,
  wiki: WikiDraft | null,
): "precedent" | "wikiTitle" | "wikiPage" | null {
  if (precedent !== null) {
    const length = [...precedent.text.trim()].length;
    if (length === 0 || length > PRECEDENT_MAX) return "precedent";
  }
  if (wiki !== null) {
    // An edit with no page loaded has no title to check yet.
    if (wiki.pageId === "") return "wikiPage";
    const length = [...wiki.title.trim()].length;
    if (length === 0 || length > TITLE_MAX) return "wikiTitle";
  }
  return null;
}

export function readBrief(item: Pick<DecisionItem, "payload" | "title">): DecisionBrief | null {
  const raw = item.payload.brief;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const clean = (v: unknown) => text(v)?.trim() ?? null;
  const options: DecisionBriefOption[] = (Array.isArray(r.options) ? r.options : []).flatMap((each) => {
    if (typeof each !== "object" || each === null || Array.isArray(each)) return [];
    const o = each as Record<string, unknown>;
    const choice = clean(o.choice);
    const label = clean(o.label);
    if (!choice || !label) return [];
    const consequence = clean(o.consequence);
    return [
      {
        choice,
        label,
        ...(consequence && { consequence }),
        ...(o.recommended === true && { recommended: true }),
      },
    ];
  });
  const evidence: DecisionBriefEvidence[] = (Array.isArray(r.evidence) ? r.evidence : []).flatMap((each) => {
    if (typeof each !== "object" || each === null || Array.isArray(each)) return [];
    const e = each as Record<string, unknown>;
    const kind = clean(e.kind);
    const label = clean(e.label);
    if (!kind || !label) return [];
    const excerpt = clean(e.excerpt);
    const href = clean(e.href);
    const refId = clean(e.refId);
    return [{ kind, label, ...(excerpt && { excerpt }), ...(href && { href }), ...(refId && { refId }) }];
  });
  const whyNow = clean(r.whyNow) ?? "";
  const ifIgnored = clean(r.ifIgnored) ?? "";
  const recommendation = clean(r.recommendation);
  if (!whyNow && !ifIgnored && !recommendation && options.length === 0 && evidence.length === 0) return null;
  return { question: clean(r.question) ?? item.title, whyNow, ifIgnored, recommendation, options, evidence };
}

export function deskCaptureProblem(
  reply: { replyOn: boolean; replyText: string },
  precedent: PrecedentDraft | null,
  wiki: WikiDraft | null,
): "replyEmpty" | "wikiBody" | ReturnType<typeof captureProblem> {
  if (reply.replyOn && reply.replyText.trim() === "") return "replyEmpty";
  const problem = captureProblem(precedent, wiki);
  if (problem !== null) return problem;
  return wiki !== null && wiki.body.trim() === "" ? "wikiBody" : null;
}
