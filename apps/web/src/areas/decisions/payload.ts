// What an item's payload says for its kind, read defensively (the payload is free JSON), and the body a
// resolution sends: the answer, a note, the hash of the effect the person saw, and what is written with
// it in the same transaction (a precedent, a wiki page).
import type { ArgsOf } from "@vanr/client";
import type { DecisionItem, DecisionKind, WikiDocKind } from "@vanr/contract";

/** Every kind the queue holds, in the order the filter shows them. */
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

/** The server's limits on a resolution: the form stops at them instead of being refused. */
export const CHOICE_MAX = 200;
export const NOTE_MAX = 2_000;
export const PRECEDENT_MAX = 4_000;
export const PATH_MAX = 300;
export const TITLE_MAX = 300;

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
  | { kind: "desk_handoff"; bridgeId: string | null };

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === "string" && each !== "") : [];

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
    case "desk_handoff":
      return { kind: item.kind, bridgeId: text(p.bridgeId) };
  }
}

/** Still waiting on a person. */
export const isOpen = (item: Pick<DecisionItem, "status">) => item.status === "pending";

/** A process question with options and no free answer takes one of them; anything else takes text. */
export function answerFits(view: KindView, choice: string): boolean {
  const answer = choice.trim();
  if (answer === "" || [...answer].length > CHOICE_MAX) return false;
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

/** `pageId: null` writes a new page; otherwise the page and the version the edit was made over. */
export type WikiDraft = {
  pageId: string | null;
  title: string;
  body: string;
  docKind: WikiDocKind;
  version: number | null;
};

export type ResolveBody = ArgsOf<"resolveDecision">["body"];

/**
 * The body of a resolution. With neither a precedent nor a page it decides once and writes nothing else.
 * Whatever is written goes in the same transaction as the decision: all of it or none.
 */
export function resolveBody(input: {
  choice: string;
  note: string;
  payloadHash: string | null;
  precedent: PrecedentDraft | null;
  wiki: WikiDraft | null;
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
  return body;
}

/** What is missing before a precedent or a page can go out with the decision; null when nothing is. */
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
