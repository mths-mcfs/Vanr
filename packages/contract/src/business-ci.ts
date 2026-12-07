// Business CI: the check a proposed action passes before it runs. Four outcomes: approved, blocked, or a
// knowledge gap (missing evidence or a missing criterion) that goes to a person. An approval never replaces the
// human approval the effect gate asks for.

export type BusinessCiOutcome = "approved" | "blocked" | "gap_criterion" | "gap_evidence";

/** The stage that decided: rules and numbers, the blind reviewer, or a debate between sectors. */
export type BusinessCiStage = "debate" | "deterministic" | "semantic";

export interface BusinessCiFinding {
  /** Policy page or rule that applies. */
  source: string | null;
  text: string;
}

export interface BusinessCiVerdict {
  findings: BusinessCiFinding[];
  outcome: BusinessCiOutcome;
  /** SHA-256 of the policies the verdict read: a cached verdict is reused only while they are the same. */
  policyHash: string;
  stage: BusinessCiStage;
  /** The strongest objection a debate raised. */
  strongestObjection?: string | null;
}
