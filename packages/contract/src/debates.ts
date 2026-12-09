// Debates: rounds between agents and people, with blind posts, synthesis and verdict.

import type { ActorRef } from "./common.ts";

export type DebateStatus = "canceled" | "done" | "open" | "stalled";

export type DebateFormat = "decision" | "plan";

/** `sector`: a sector seated at a cross-sector debate, arguing from its own official policies and precedents. */
export interface DebateSpeaker {
  id: string;
  type: "agent" | "person" | "sector";
}

/** `standard`: the plain debate. `calibrated`: a different lens per agent in round 0 and calibrated confidence after. */
export type DebateStyle = "calibrated" | "standard";

/**
 * A speaker's role. `debater` votes. `devil` (devil's advocate) attacks the leading position and doesn't vote.
 * `checker` (agents only) checks each position's evidence against the workspace wiki after each round and doesn't vote.
 */
export type DebateRole = "checker" | "debater" | "devil";

/**
 * A role that isn't `debater`. While the debate is anonymous an agent's role shows only with its pseudonym
 * (`speaker` null), in pseudonym order: with the name or the table's order the role would say who is who.
 */
export interface DebateRoleEntry {
  pseudonym: string | null;
  role: DebateRole;
  speaker: DebateSpeaker | null;
}

/** A veto from a person at the table or whoever runs the debate: the verdict counts for nothing and creates nothing. */
export interface DebateVeto {
  at: string;
  by: string;
  reason: string;
}

/** A person's vote: one per person, apart from the agents' majority; it decides nothing. */
export interface DebatePersonVote {
  answer: string;
  at: string;
  key: string;
  userId: string;
}

/** What a synthesis proposes to turn into a wiki page or an issue. */
export interface DebateDestinationDraft {
  body: string;
  kind: "issue" | "wiki";
  title: string;
}

/**
 * A destination of the verdict: created only when whoever runs the debate approves it, bound to the hash of the
 * proposal they saw (`payloadHash`).
 */
export interface DebateDestination extends DebateDestinationDraft {
  decidedAt?: string;
  decidedBy?: string;
  id: string;
  payloadHash: string;
  proposedBy: ActorRef;
  status: "applied" | "proposed" | "refused";
  /** The page's slug or the issue's id, once applied. */
  targetId?: string;
}

/** One confidence band of a participant's track record: final positions stated in it, and how many were right. */
export interface DebateCalibrationBin {
  hits: number;
  n: number;
}

/** Five confidence bands: [0, 0.2), [0.2, 0.4) … [0.8, 1]. */
export type DebateCalibration = DebateCalibrationBin[];

/** One claim the checker looked up. */
export interface DebateEvidenceCheck {
  claim: string;
  /** The pseudonym of the participant whose evidence was checked ("A"). */
  participant: string;
  /** Where the check came from (a page title); empty when nothing was found. */
  source: string;
  verdict: "refuted" | "supported" | "unverified";
}

export interface Debate {
  id: string;
  agentIds: string[];
  /** true while the debate is open: agent posts show only the pseudonym. */
  anonymous: boolean;
  awaitedUserId: string | null;
  channelId: string | null;
  createdAt: string;
  createdBy: ActorRef;
  deadline: string | null;
  /** The verdict's destinations (wiki page or issue), each one created only on approval. */
  destinations: DebateDestination[];
  endReason: DebateEndReason | null;
  /** The agents and sectors thinking right now (their turn, or the lead's synthesis). */
  engagedAgentIds: string[];
  format: DebateFormat;
  goal: string;
  leadAgentId: string | null;
  leadUserId: string | null;
  /** Answer options (empty = free text). */
  options: string[];
  origin: {
    agentId?: string;
    channelId?: string;
    issueSeq?: number;
    kind: "issue" | "manual" | "routine" | "suggestion";
  } | null;
  /** The people's votes, apart from the agents' majority. */
  peopleVotes: DebatePersonVote[];
  phase: "concluding" | "debating" | "human_turn" | null;
  /** Pseudonym of each agent, only after it is revealed. */
  pseudonyms: Record<string, string> | null;
  requesterUserId: string | null;
  /** Roles other than `debater`. */
  roles: DebateRoleEntry[];
  round: number;
  roundLimit: number;
  /** Sectors seated at a cross-sector debate. */
  sectorIds?: string[];
  speakers: DebateSpeaker[];
  spendCapPercent: number | null;
  spendCapUsd: number | null;
  /**
   * Which turn stalled. While the debate is anonymous the agent shows only by its pseudonym (`agentId` null); the
   * lead's synthesis keeps its id, which the table already shows, and no pseudonym.
   */
  stallInfo: { agentId: string | null; pseudonym: string | null; reason: string; round: number } | null;
  status: DebateStatus;
  style: DebateStyle;
  title: string;
  updatedAt: string;
  userIds: string[];
  verdictState: DebateVerdict | null;
  veto: DebateVeto | null;
  /** People who still owe their position in this round (rounds run in parallel). */
  waitingUserIds: string[];
}

/** A participant's position in a round. Confidence is shown, it does not weight the vote. */
export interface DebateClaim {
  answer: string;
  changed: boolean;
  confidence: number | null;
  evidence: string[];
  key: string;
  reason: string;
}

export interface DebatePost {
  id: string;
  /** null while the debate is open and the post is an agent's or a sector's: only the `pseudonym` shows. */
  author: DebateSpeaker | null;
  body: string;
  claimData: DebateClaim | null;
  createdAt: string;
  kind: "check" | "comment" | "free" | "out_of_budget" | "speaker" | "synthesis" | "turn";
  meta: Record<string, unknown>;
  /** The agent's pseudonym in the debate (A, B...). */
  pseudonym: string | null;
  replyTo: string | null;
  round: number;
  runId: string | null;
  wantsExtraRound: boolean;
}

export interface DebateMajorityGroup {
  answer: string;
  count: number;
  key: string;
  meanConfidence: number | null;
  /** Pseudonyms (or ids, once revealed) of who is in the group. */
  members: string[];
}

export interface DebateMajority {
  groups: DebateMajorityGroup[];
  tie: boolean;
  total: number;
  unanimous: boolean;
  winner: string | null;
  winnerKey: string | null;
}

export type DebateEndReason = "budget" | "concluded" | "deadline" | "max_rounds" | "no_change" | "unanimous";

export interface DebateDisagreement {
  point: string;
  sides: { mustProve: string; position: string }[];
}

export interface DebateSynthesis {
  /** Majority in round 0 (baseline) and in the last round. */
  baseline?: DebateMajority | null;
  endReason?: DebateEndReason | null;
  /** `budget`: the cap ran out and the synthesis came from the majority, without a model. */
  fallback?: "budget" | null;
  final?: DebateMajority | null;
  format: DebateFormat;
  revision: number;
  structured: {
    agreements?: string[];
    decision?: string;
    /** What the synthesis proposes to turn into a wiki page or an issue (each one waits for approval). */
    destinations?: DebateDestinationDraft[];
    disagreements?: DebateDisagreement[];
    dissent?: string[];
    items?: { owner?: string; step?: string; title: string }[];
    summary: string;
  };
}

export interface DebateRoundView {
  /** Simple majority of the agents in the round (closed rounds only). */
  majority: DebateMajority | null;
  posts: string[];
  round: number;
}

export interface DebateVerdict {
  acceptedAt: string;
  endorsedBy: string;
  revertedAt?: string;
  revertedBy?: string;
  state: "accepted" | "reverted";
}

export interface DebateDetail extends Debate {
  /** Each agent's calibration from its track record (calibrated style); null while anonymous, it would say who is who. */
  calibration: Record<string, DebateCalibration> | null;
  issues: { id: string; number: number; title: string }[];
  /** Majority of the people's votes; null without votes. */
  peopleMajority: DebateMajority | null;
  posts: DebatePost[];
  /** Posts already submitted in the current round (hidden until everyone answers). */
  sealedCount: number;
  /** Debate spend so far (USD); null without view_usage. */
  spentUsd: number | null;
  synthesis: DebateSynthesis | null;
  track: { roundLimit: DebateRoundView[]; synthesis: string | null };
}

export interface DebateMetrics {
  /** Debates with a verdict accepted / reverted within 30 days of acceptance. */
  accepted: number;
  blindReviews: { debate: number; single: number; tie: number };
  challenged: number;
  /** Share of debates with a challenge round in which some position changed (theater alarm if low). */
  changedDebates: number;
  days: number;
  endReasons: Partial<Record<DebateEndReason, number>>;
  /** Mean cost per concluded debate (USD); null without view_usage. */
  meanCostUsd: number | null;
  reverted30: number;
  settled: number;
  /** Few position changes across many debates: cut down to round 0 + synthesis. */
  theater: boolean;
}

export interface DebateSuggestion {
  agentIds: string[];
  debateId: string | null;
  goal: string;
  messageId: string;
  proposerAgentId: string;
  state: "accepted" | "dismissed" | "pending";
  title: string;
}

/**
 * Cost of opening a debate: `upToUsd` is the cap, the sum of what each call can reserve (every agent turn
 * and the synthesis, with the conversation at its maximum size). The real cost never exceeds it. Null for
 * whoever can't `view_usage`.
 */
export interface DebateEstimate {
  calls: number;
  upToUsd: number | null;
}

/**
 * Body of opening a debate. `rounds`: challenge rounds after round 0 (0 = a vote). A cross-sector debate seats
 * `sectorIds` (the Principal Agent writes its synthesis) and leaves `agentIds` empty.
 */
export interface CreateDebateBody {
  agentIds: string[];
  sectorIds?: string[];
  channelId?: string;
  deadline?: string;
  format?: DebateFormat;
  goal: string;
  options?: string[];
  rounds?: number;
  sourceIssueId?: string;
  speakers?: DebateSpeaker[];
  /** The debate's cap in % of the monthly budget of the cheapest agent or sector at the table. */
  spendCapPercent?: number;
  /** Roles other than `debater`; a role goes only to a speaker at the table, and `checker` only to an agent. */
  roles?: { role: DebateRole; speaker: DebateSpeaker }[];
  style?: DebateStyle;
  title: string;
  userIds?: string[];
}

/** The person's vote; null takes it back. */
export interface DebateVoteBody {
  answer: string | null;
}

/** The person takes a role at the table (and sits, if they weren't); null leaves the table. */
export interface DebateTakeRoleBody {
  role: "debater" | "devil" | null;
}

export interface DebateVetoBody {
  reason: string;
}

/** Approves a destination: the hash of the proposal that was seen, and the host's explicit edits on top. */
export interface DebateApproveDestinationBody {
  body?: string;
  payloadHash: string;
  title?: string;
}

/** A post: the position of a person at the table on their turn, otherwise a comment. */
export interface DebatePostBody {
  /** The person's answer in the round (when they hold a speaker slot). */
  answer?: string;
  body: string;
  confidence?: number;
  replyTo?: string;
  wantsExtraRound?: boolean;
}

export interface DebateParticipantsBody {
  addSpeakerUserIds?: string[];
  agentsToAdd?: string[];
  agentsToRemove?: string[];
  peopleToAdd?: string[];
  peopleToRemove?: string[];
  removeSpeakerUserIds?: string[];
}

/** An item of the synthesis that becomes an issue. */
export interface DebateIssueItem {
  description?: string;
  owner?: string;
  step?: string;
  title: string;
}

export interface DebateIssuesBody {
  items: DebateIssueItem[];
}

export interface DebateIssuesResult {
  issues: { id: string; number: number; title: string }[];
  numbers: number[];
}

export interface DebateVerdictBody {
  action: "accept" | "revert";
}

/** Blind read: the synthesis against a single agent's answer, in an order drawn once per person. */
export interface DebateBlindReview {
  a: string;
  b: string;
  pick: "a" | "b" | "tie" | null;
}

export interface DebateReviewPickBody {
  pick: "a" | "b" | "tie";
}

/** What the person changes in a suggestion before opening it. */
export interface DebateSuggestionOverrides {
  agentIds?: string[];
  goal?: string;
  rounds?: number;
  title?: string;
}

export interface AcceptedDebateSuggestion {
  debate: DebateDetail;
  suggestion: DebateSuggestion;
}
