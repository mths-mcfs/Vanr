export type FailedTestNormalization = "strip-timing" | "strip-ms" | "raw";

export interface FailedTestsRule {
  readonly contains: string;
  readonly count?: number;
  readonly normalization?: FailedTestNormalization;
}

export interface MutantRun {
  readonly file: string;
  readonly pattern: string;
  readonly env: Readonly<Record<string, string>>;
  readonly preload?: string;
  readonly exitZeroMessage: string;
  readonly broken?: readonly string[];
  readonly labels?: readonly string[];
  readonly requiredOutput?: readonly string[];
  readonly forbiddenOutput?: readonly string[];
  readonly failedTests?: FailedTestsRule;
}

export interface MutantCheck {
  readonly id: string;
  readonly name: string;
  readonly failFast?: boolean;
  readonly runs: readonly MutantRun[];
}

const POSTGRES_URL = "postgres://postgres@localhost:5432/vanr_test";
const POSTGRES_ENV = { VANR_TEST_POSTGRES_URL: POSTGRES_URL } as const;
const DROP_LOCKS_ENV = { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_DROP_LOCKS: "1" } as const;
const LOCK_BROKEN = ["LOCK_WAIT_TIMEOUT", "CONNECTION_CLOSED", "Unhandled error", "timed out"] as const;
const FENCE_BROKEN = ["CONNECTION_CLOSED", "Unhandled error", "timed out"] as const;

export const MUTANT_CHECKS: readonly MutantCheck[] = [
  {
    id: "concurrency",
    name: "The forced lock tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/concurrency-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["invite", "notice", "channel", "deleted-post", "deleted-notice"],
      },
    ],
  },
  {
    id: "outbox-claim",
    name: "The forced outbox claim test fails without the condition",
    runs: [
      {
        file: "apps/server/test/outbox-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced outbox claim test passed without the condition",
        broken: LOCK_BROKEN,
        labels: ["outbox"],
        failedTests: { contains: "forced", count: 1, normalization: "raw" },
      },
    ],
  },
  {
    id: "runner-locks",
    name: "The forced runner lock tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/runners-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced runner lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["job-done", "job-tail", "intervention-start", "sandbox", "browser-policy"],
      },
    ],
  },
  {
    id: "issue-locks",
    name: "The forced issue lock tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/issues-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced issue lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: [
          "issue-number",
          "issue-move",
          "issue-place",
          "consolidation-apply",
          "issue-criterion",
          "issue-column-add",
          "skill-from-run",
        ],
        failedTests: { contains: "forced", count: 7 },
      },
    ],
  },
  {
    id: "owner-locks",
    name: "The forced owner lock tests fail without the lock",
    runs: [
      {
        file: "apps/server/test/workspaces-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced owner lock tests passed without the lock",
        broken: LOCK_BROKEN,
        labels: ["owner-demote", "owner-leave"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "undo-locks",
    name: "The forced undo lock tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/control-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced undo lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["undo-twice", "undo-vs-edit", "undo-vs-send"],
        failedTests: { contains: "forced", count: 3 },
      },
    ],
  },
  {
    id: "undo-action-lock",
    name: "The forced undo-twice test fails without the action's lock alone",
    runs: [
      {
        file: "apps/server/test/control-postgres.test.ts",
        pattern: "forced: the second undo",
        preload: "./apps/server/test/drop-action-lock.ts",
        env: POSTGRES_ENV,
        exitZeroMessage: "the forced undo-twice test passed without the action's lock",
        broken: LOCK_BROKEN,
        requiredOutput: ["drop-action-lock: the undo's action lock is left out"],
        labels: ["undo-twice"],
      },
    ],
  },
  {
    id: "calendar-forced",
    name: "The forced calendar lock test fails without the locks",
    runs: [
      {
        file: "apps/server/test/calendar-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced calendar lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["calendar-split-all"],
        failedTests: { contains: "forced", count: 1 },
      },
    ],
  },
  {
    id: "calendar-ordered",
    name: "The ordered calendar lock test fails without the family's ordered lock",
    runs: [
      {
        file: "apps/server/test/calendar-postgres.test.ts",
        pattern: "ordered",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_DROP_ORDERED_LOCKS: "1" },
        exitZeroMessage: "the ordered calendar lock tests passed without the ordered lock",
        broken: LOCK_BROKEN,
        labels: ["calendar-family-order"],
        failedTests: { contains: "ordered", count: 1 },
      },
    ],
  },
  {
    id: "debate-locks",
    name: "The forced debate lock tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/debates-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced debate lock tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["debate-answer", "debate-stop", "debate-comment"],
        failedTests: { contains: "forced", count: 3 },
      },
    ],
  },
  {
    id: "routine-fire",
    name: "The forced routine fire test fails without the lock",
    runs: [
      {
        file: "apps/server/test/routines-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced routine fire test passed without the lock",
        broken: LOCK_BROKEN,
        labels: ["routine-fire"],
        failedTests: { contains: "forced", count: 1 },
      },
    ],
  },
  {
    id: "connector-locks",
    name: "The forced connection lock tests fail without the row lock",
    runs: [
      {
        file: "apps/server/test/connectors-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced connection lock tests passed without the row lock",
        broken: LOCK_BROKEN,
        labels: ["refresh", "step-up", "revoke", "access", "channel-rules"],
        failedTests: { contains: "forced", count: 5 },
      },
    ],
  },
  {
    id: "storage-race",
    name: "The storage race test fails without the row locks",
    runs: [
      {
        file: "apps/server/test/storage-postgres.test.ts",
        pattern: "on Postgres",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_STORAGE_UNLOCKED: "1" },
        exitZeroMessage: "the storage race test passed without the row locks",
        requiredOutput: ['Received: "accepted"'],
      },
    ],
  },
  {
    id: "bases-locks",
    name: "The bases lock tests fail without the one order and without the view locks",
    runs: [
      {
        file: "apps/server/test/bases-postgres.test.ts",
        pattern: "forced interleaving: deleting",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_BASES_LOCKS: "own" },
        exitZeroMessage: "a bases lock test passed with its lock turned off",
        requiredOutput: ['Expected to not contain: "base.busy"', " 2 fail"],
      },
      {
        file: "apps/server/test/bases-postgres.test.ts",
        pattern: "forced interleaving: views",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_BASES_LOCKS: "none" },
        exitZeroMessage: "a bases lock test passed with its lock turned off",
        requiredOutput: [
          'Expected: "base.too_many_views"',
          'Expected: "base.last_view"',
          "Expected: 4",
          " 3 fail",
        ],
      },
    ],
  },
  {
    id: "bases-links",
    name: "The bases links tests fail with the rows locked before the source and with a waiting row lock",
    failFast: true,
    runs: [
      {
        file: "apps/server/test/bases-relations-postgres.test.ts",
        pattern: "forced interleaving: links",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_BASES_LINKS: "late" },
        exitZeroMessage: "the bases links tests passed with VANR_TEST_BASES_LINKS=late",
        failedTests: { contains: "forced interleaving: links: a source another write holds", count: 1 },
        requiredOutput: ["Expected: false"],
      },
      {
        file: "apps/server/test/bases-relations-postgres.test.ts",
        pattern: "forced interleaving: links",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_BASES_LINKS: "wait" },
        exitZeroMessage: "the bases links tests passed with VANR_TEST_BASES_LINKS=wait",
        failedTests: {
          contains: "forced interleaving: links: a dependent row another transaction holds",
          count: 1,
        },
        requiredOutput: ["Expected: false"],
      },
    ],
  },
  {
    id: "wiki-race",
    name: "The wiki lock race test fails without the row lock",
    runs: [
      {
        file: "apps/server/test/wiki.test.ts",
        pattern: "on Postgres",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_WIKI_UNLOCKED: "1" },
        exitZeroMessage: "the wiki lock race test passed without the row lock",
        forbiddenOutput: ["Unhandled error"],
        requiredOutput: ['"save 200"', '"move 200"', '"trash 200"'],
      },
    ],
  },
  {
    id: "wiki-for-update",
    name: "The wiki links test deadlocks with the old FOR UPDATE row lock",
    runs: [
      {
        file: "apps/server/test/wiki.test.ts",
        pattern: "on Postgres",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_WIKI_FOR_UPDATE: "1" },
        exitZeroMessage: "the linked saves test passed with FOR UPDATE",
        requiredOutput: ['"409 wiki.busy"'],
      },
    ],
  },
  {
    id: "wiki-member-unlocked",
    name: "The wiki attachment test lets a removal through without the membership lock",
    runs: [
      {
        file: "apps/server/test/wiki.test.ts",
        pattern: "wiki attachments on Postgres",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_WIKI_MEMBER_UNLOCKED: "1" },
        exitZeroMessage: "the wiki attachment test passed without the membership lock",
        requiredOutput: ['"the removal ended before the attachment"'],
      },
    ],
  },
  {
    id: "wiki-annotations",
    name: "The proposal decision race test fails without the row locks",
    runs: [
      {
        file: "apps/server/test/wiki-annotations-postgres.test.ts",
        pattern: "forced: two decisions",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_WIKI_ANNOTATIONS_UNLOCKED: "1" },
        exitZeroMessage: "the proposal decision race test passed without the row locks",
        forbiddenOutput: ["Unhandled error"],
        requiredOutput: ['"decide": "500 internal,200"'],
        failedTests: { contains: "forced", count: 1, normalization: "strip-ms" },
      },
    ],
  },
  {
    id: "wiki-no-snapshot",
    name: "The wiki read tests leak without the snapshot",
    runs: [
      {
        file: "apps/server/test/wiki-annotations-postgres.test.ts",
        pattern: "forced: a .* read held",
        env: { VANR_TEST_POSTGRES_URL: POSTGRES_URL, VANR_TEST_WIKI_NO_SNAPSHOT: "1" },
        exitZeroMessage: "the wiki read tests passed without the snapshot",
        forbiddenOutput: ["Unhandled error"],
        requiredOutput: [
          '"leaked": "SECRET AFTER in the page read"',
          '"leaked": "SECRET AFTER in the version read"',
          '"leaked": "SECRET AFTER in the annotations read"',
          '"leaked": "SECRET AFTER in the panel read"',
        ],
        failedTests: { contains: "forced", count: 4, normalization: "strip-ms" },
      },
    ],
  },
  {
    id: "assignment-answers",
    name: "The forced assignment answer tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/assignment-routes-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced assignment answer tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: [
          "submission-answer",
          "decision-opinion",
          "submission-checklist",
          "suggestion-answer",
          "command-rules",
          "assignment-transfer",
          "assignment-limits",
          "assignment-runner",
        ],
        failedTests: { contains: "forced", count: 8 },
      },
    ],
  },
  {
    id: "assignment-work",
    name: "The forced assignment work and validation tests fail without the lock",
    runs: [
      {
        file: "apps/server/test/assignment-engine-postgres.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced assignment work test passed without the lock",
        broken: LOCK_BROKEN,
        labels: ["work-claim", "validate-claim"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "assignment-fence",
    name: "The forced assignment fence test fails without the fence",
    runs: [
      {
        file: "apps/server/test/assignment-recovery.test.ts",
        pattern: "forced",
        env: { VANR_TEST_DROP_LOCKS: "1" },
        exitZeroMessage: "the forced assignment fence test passed without the fence",
        broken: FENCE_BROKEN,
        labels: ["run-fence"],
        failedTests: { contains: "forced" },
      },
    ],
  },
  {
    id: "admission",
    name: "The forced admission tests fail without the conversation's admission",
    runs: [
      {
        file: "apps/server/test/runtime-durability.test.ts",
        pattern: "forced",
        preload: "./apps/server/test/drop-admission.ts",
        env: {},
        exitZeroMessage: "the forced admission tests passed without the admission",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-admission: the conversation's admission is left out"],
        labels: ["admission", "readmit"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "sector-budget",
    name: "The forced sector budget tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/sector-budget-lock.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced sector budget tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["sector-budget", "sector-delete", "sector-month"],
        failedTests: { contains: "forced", count: 3 },
      },
    ],
  },
  {
    id: "domain-events",
    name: "The forced domain event tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/domain-events-lock.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced domain event tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["domain-events-claim", "domain-events-now"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "process-runs",
    name: "The forced process run tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/process-runs-lock.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced process run tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["process-publish", "process-launch-pause", "process-delete-launch"],
        failedTests: { contains: "forced", count: 3 },
      },
    ],
  },
  {
    id: "routine-process",
    name: "The forced process routine test fails without the lock",
    runs: [
      {
        file: "apps/server/test/routines-process.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced process routine tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["routine-sector-pause"],
        failedTests: { contains: "forced", count: 1 },
      },
    ],
  },
  {
    id: "decisions",
    name: "The forced decision tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/decisions-lock.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced decision tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["decision-resolve", "decision-requester"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "joined-locks",
    name: "The forced joined tests fail without the locks",
    runs: [
      {
        file: "apps/server/test/post-bots-joined-locks.test.ts",
        pattern: "forced",
        env: DROP_LOCKS_ENV,
        exitZeroMessage: "the forced joined tests passed without the locks",
        broken: LOCK_BROKEN,
        labels: ["joined-decision-wake", "joined-pause-reserve", "joined-pause-launch"],
        failedTests: { contains: "forced", count: 3 },
      },
    ],
  },
  {
    id: "desk-delivery-fence",
    name: "The forced desk delivery ownership test fails without the claim token fence",
    runs: [
      {
        file: "apps/server/test/desk-runtime-postgres.test.ts",
        pattern: "forced: stale outbound claim",
        preload: "./apps/server/test/drop-desk-delivery-fence.ts",
        env: POSTGRES_ENV,
        exitZeroMessage: "the forced desk delivery test passed without the claim token fence",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-desk-delivery-fence: deliveryClaimToken checks left out"],
        labels: ["desk-delivery-fence"],
        failedTests: { contains: "forced", count: 1 },
      },
    ],
  },
  {
    id: "desk-turn-claim-fence",
    name: "The forced desk turn claim lock and lease fence tests fail without the lock or fence",
    runs: [
      {
        file: "apps/server/test/desk-runtime-postgres.test.ts",
        pattern: "forced: (two workers contending for the same due desk turn|expired desk turn lease)",
        preload: "./apps/server/test/drop-desk-turn-claim-lock.ts",
        env: POSTGRES_ENV,
        exitZeroMessage: "the forced desk turn tests passed without the claim lock or lease fence",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-desk-turn-claim-lock: desk turn claim lock and lease fence left out"],
        labels: ["desk-turn-claim", "desk-turn-lease-fence"],
        failedTests: { contains: "forced", count: 2 },
      },
    ],
  },
  {
    id: "desk-health-probe-lock",
    name: "The forced desk credential health probe test fails without the row lock",
    runs: [
      {
        file: "apps/server/test/desk-runtime-postgres.test.ts",
        pattern: "forced: two workers contending for an expired open credential",
        preload: "./apps/server/test/drop-desk-health-probe-lock.ts",
        env: POSTGRES_ENV,
        exitZeroMessage: "the forced desk health probe test passed without the row lock",
        broken: LOCK_BROKEN,
        requiredOutput: ["drop-desk-health-probe-lock: desk credential health FOR UPDATE lock left out"],
        labels: ["desk-health-probe"],
        failedTests: { contains: "forced", count: 1 },
      },
    ],
  },
  {
    id: "desk-health-invariants",
    name: "The desk health invariant tests fail when fallback, dedupe, or deadline guards are removed",
    runs: [
      {
        file: "apps/server/src/desk/health.test.ts",
        pattern: "zero silent platform fallback",
        preload: "./apps/server/test/drop-desk-health-invariants.ts",
        env: { VANR_TEST_DESK_HEALTH_MUTANT: "no-platform-fallback" },
        exitZeroMessage: "the zero silent platform fallback test passed without the credential guard",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-desk-health-invariants: platform fallback guard left out"],
        failedTests: { contains: "zero silent platform fallback", count: 1 },
      },
      {
        file: "apps/server/src/desk/health.test.ts",
        pattern: "401 incident dedupe",
        preload: "./apps/server/test/drop-desk-health-invariants.ts",
        env: { VANR_TEST_DESK_HEALTH_MUTANT: "incident-dedupe" },
        exitZeroMessage: "the 401 incident dedupe test passed without the dedupe guard",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-desk-health-invariants: incident dedupe left out"],
        failedTests: { contains: "401 incident dedupe", count: 1 },
      },
      {
        file: "apps/server/src/desk/health.test.ts",
        pattern: "post-outage expired deadline",
        preload: "./apps/server/test/drop-desk-health-invariants.ts",
        env: { VANR_TEST_DESK_HEALTH_MUTANT: "deadline-gate" },
        exitZeroMessage: "the post-outage expired deadline test passed without the deadline gate",
        broken: FENCE_BROKEN,
        requiredOutput: ["drop-desk-health-invariants: deadline gate left out"],
        failedTests: { contains: "post-outage expired deadline", count: 1 },
      },
    ],
  },
];
