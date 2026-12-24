// Which journey covers each of the product's 31 end-to-end journeys, by file and test title. A journey
// that is only partly covered names what still has to cover the rest: a later box of #40 (P28 to P35),
// or an issue. `coverage.test.ts` fails when a file or a title listed here does not exist.

/** One test: its file in this folder, and its own title as written in `test("…")`. */
export interface JourneyTest {
  readonly file: `${string}.e2e.ts`;
  readonly test: string;
}

/** What brings the rest of a journey: a later box of #40, or an issue of this repository. */
export type Pending = "P28" | "P29" | "P30" | "P31" | "P32" | "P33" | "P34" | "P35" | `#${number}`;

export type Coverage =
  | { readonly status: "covered"; readonly by: readonly JourneyTest[] }
  | {
      readonly status: "partial";
      readonly by: readonly JourneyTest[];
      /** What the tests listed do not check yet. */
      readonly missing: string;
      readonly rest: Pending;
    }
  | { readonly status: "pending"; readonly rest: Pending };

export type Journey = { readonly journey: number; readonly name: string } & Coverage;

export const COVERAGE: readonly Journey[] = [
  {
    journey: 1,
    name: "Create an agent, talk to it, use a tool and stop a run",
    status: "partial",
    by: [
      {
        file: "agents.e2e.ts",
        test: "an owner finds the Principal Agent in the workspace's settings, with no team, harness or archive",
      },
      {
        file: "chat.e2e.ts",
        test: "message an agent, watch the reply stream in, and open the result of the tool it used",
      },
      {
        file: "principal-control-plane.e2e.ts",
        test: "one Principal Agent sets up a sector and its process in threads, the sector runs it with no agent, and its desk queues a knowledge gap",
      },
    ],
    missing:
      "Stopping another run and the usage after the chat. The workspace's one agent is set up in its settings, not created.",
    rest: "#159",
  },
  {
    journey: 2,
    name: "The handle of an archived agent",
    // Multi-bot agent archiving was removed with migration 0021. This verifies the Principal Agent
    // cannot be archived (DELETE returns 409 `agent.principal`), its handle is fixed and non-editable,
    // no archive control is rendered, and legacy agent routes redirect to `/agent`.
    status: "covered",
    by: [
      {
        file: "agents.e2e.ts",
        test: "legacy agent routes redirect to the Principal Agent, whose handle stays fixed with no archive",
      },
    ],
  },
  {
    journey: 3,
    name: "Sign up and come back",
    status: "partial",
    by: [
      {
        file: "account.e2e.ts",
        test: "sign up: a new person creates an account and is asked to name a workspace",
      },
      { file: "account.e2e.ts", test: "sign in: a member signs out, then signs back in to the workspace" },
    ],
    missing: "Signing back in uses the seeded workspace, not one named after the sign-up.",
    rest: "#164",
  },
  {
    journey: 4,
    name: "A wrong password",
    status: "covered",
    by: [
      {
        file: "account.e2e.ts",
        test: "sign in with a wrong password: the person is told, and stays on the sign-in page",
      },
    ],
  },
  {
    journey: 5,
    name: "A protected route sends to sign-in and back",
    status: "partial",
    by: [
      { file: "account.e2e.ts", test: "sign in: a member signs out, then signs back in to the workspace" },
    ],
    missing: "Opening the onboarding signed out and landing back on it after signing in.",
    rest: "#164",
  },
  {
    journey: 6,
    name: "The language before signing in",
    status: "covered",
    by: [
      {
        file: "account.e2e.ts",
        test: "the language picked before signing in changes the page and the document's language",
      },
    ],
  },
  {
    journey: 7,
    name: "An invitation already accepted",
    status: "covered",
    by: [
      {
        file: "account.e2e.ts",
        test: "an invitation already accepted leads its member in and is closed to a visitor",
      },
    ],
  },
  {
    journey: 8,
    name: "A base edited together",
    status: "partial",
    by: [
      {
        file: "bases.e2e.ts",
        test: "bases: a relation links projects to tasks and a rollup adds up their hours",
      },
    ],
    missing:
      "Cells, a formula, search, the board and a row's page, edited while another person follows live.",
    rest: "#160",
  },
  {
    journey: 9,
    name: "Import a CSV and a linked view",
    status: "covered",
    by: [{ file: "bases.e2e.ts", test: "bases: import a CSV and edit its rows through a linked view" }],
  },
  {
    journey: 10,
    name: "A live channel",
    status: "partial",
    by: [
      { file: "channels.e2e.ts", test: "a public channel made by one person is found and joined by another" },
      {
        file: "threads.e2e.ts",
        test: "reply in a thread, get an agent's answer there, find it in the list and close it",
      },
      {
        file: "chat.e2e.ts",
        test: "a private draft stays the asker's until posted; an edit doesn't run the agent again; a deleted message leaves search; no-@ mode, then a queued message sent now",
      },
    ],
    missing: "Typing, mentions and reactions seen by the other person.",
    rest: "#159",
  },
  {
    journey: 11,
    name: "Read only once the tab is visible",
    status: "covered",
    by: [{ file: "chat.e2e.ts", test: "read only once the tab is visible" }],
  },
  {
    journey: 12,
    name: "A private channel",
    status: "partial",
    by: [{ file: "channels.e2e.ts", test: "a private channel shows to a person once they are added" }],
    missing: "Focus kept inside the participants dialog.",
    rest: "#159",
  },
  {
    journey: 13,
    name: "Pair a runner and run a command on it",
    status: "partial",
    by: [
      {
        file: "runners.e2e.ts",
        test: "an owner pairs a runner by code, and the runner receives its credential",
      },
      {
        file: "integrated.e2e.ts",
        test: "from sign-up to a paired runner: an owner and a member work across the areas with an agent",
      },
    ],
    missing:
      "Running a command: an agent's terminal left with the multi-bot agents, and a sector's `validate.run` has no journey yet.",
    rest: "#287",
  },
  {
    journey: 14,
    name: "Live view of an agent's browser, and taking it over",
    // `runner-requests.ts` requires an agent-bound runner, while the Principal Agent has none and a
    // sector's browser takeover endpoint/UI does not exist yet (tracked on #287).
    status: "pending",
    rest: "#287",
  },
  {
    journey: 15,
    name: "An assignment from start to done",
    status: "partial",
    by: [
      { file: "assignments.e2e.ts", test: "an assignment goes from a goal to done" },
      { file: "assignments.e2e.ts", test: "a decision and a review wait on the owner, who answers them" },
    ],
    missing: "Accepting the agent's submission.",
    rest: "#163",
  },
  {
    journey: 16,
    name: "Pair by a code typed by hand",
    status: "partial",
    by: [
      {
        file: "runners.e2e.ts",
        test: "a code typed by hand that was already used is refused and can be typed again",
      },
    ],
    missing: "Confirming the typed code: the test declines it.",
    rest: "#159",
  },
  {
    journey: 17,
    name: "A mention notification",
    status: "covered",
    by: [
      {
        file: "inbox.e2e.ts",
        test: "a mention arrives in the inbox; opening it reads it and snoozing it mutes it",
      },
    ],
  },
  {
    journey: 18,
    name: "A file and its versions",
    status: "partial",
    by: [{ file: "files.e2e.ts", test: "upload a file, then a new version of it" }],
    missing: "Another person seeing the new version, an edit conflict and the trash.",
    rest: "#161",
  },
  {
    journey: 19,
    name: "A wiki page written together",
    status: "partial",
    by: [
      {
        file: "wiki.e2e.ts",
        test: "edit a page together: each sees the other's change before it is published",
      },
    ],
    missing: "Following a missing link, the backlink and an edit conflict.",
    rest: "#162",
  },
  {
    journey: 20,
    name: "Issues on the board",
    status: "partial",
    by: [
      { file: "issues.e2e.ts", test: "write an issue, drag it, move it from the keyboard and open it" },
      {
        file: "issues.e2e.ts",
        test: "peek from the keyboard, save a view with an OR filter and delegate to an agent",
      },
    ],
    missing: "Finding the issue through search.",
    rest: "#161",
  },
  {
    journey: 21,
    name: "A debate an agent suggests in chat",
    status: "partial",
    by: [
      {
        file: "debates.e2e.ts",
        test: "an agent suggests a debate in chat, one suggestion is dismissed, and an accepted one opens with its suggestion origin",
      },
    ],
    missing:
      "The web chat UI does not render an interactive card for message.meta.debateSuggestion yet, so dismissing and accepting use the API before opening the created debate.",
    rest: "#163",
  },
  {
    journey: 22,
    name: "A blind debate with a person at the table",
    status: "partial",
    by: [
      {
        file: "debates.e2e.ts",
        test: "two agents and a person argue a vote and the owner reads and accepts the verdict",
      },
    ],
    missing: "The agents' names hidden until the reveal.",
    rest: "#163",
  },
  {
    journey: 23,
    name: "A routine and the calendar",
    status: "covered",
    by: [
      {
        file: "calendar-routines.e2e.ts",
        test: "a weekly series shows a week later, and is cut from that occurrence on",
      },
      {
        file: "calendar-routines.e2e.ts",
        test: "a routine written here runs by hand and shows its finished run",
      },
      {
        file: "calendar-routines.e2e.ts",
        test: "an edit is tested on its draft, published as the next version, and a failure alerts the owner",
      },
      {
        file: "calendar-routines.e2e.ts",
        test: "an agent's routine answers in the direct conversation, a run is skipped, an event is dragged back and forth, and a proposal is picked",
      },
    ],
  },
  {
    journey: 24,
    name: "Approvals and actions that can be undone",
    status: "partial",
    by: [
      {
        file: "control.e2e.ts",
        test: "approve an agent's post, then undo it from the receipt before it goes out",
      },
      { file: "control.e2e.ts", test: "a member sees the request and who decides it, without the decision" },
      {
        file: "chat.e2e.ts",
        test: "approve an agent's post from the card in the conversation, then withdraw it from its receipt",
      },
    ],
    missing: "Rejecting, answering an agent's question, reviewing a proposal and editing before approving.",
    rest: "#163",
  },
  {
    journey: 25,
    name: "An MCP server an agent uses",
    status: "partial",
    by: [
      {
        file: "connectors.e2e.ts",
        test: "an owner adds an MCP server, reviews what each tool may do, and the decision holds",
      },
      {
        file: "connectors.e2e.ts",
        test: "an outside agent with a member's token reads what the member reads, and never another's private channel",
      },
    ],
    missing:
      "A tool call: an agent's MCP call left with the multi-bot agents, and a sector process's `connector_action` has no journey yet.",
    rest: "#287",
  },
  {
    journey: 26,
    name: "From sign-up to a paired runner",
    status: "covered",
    by: [
      {
        file: "integrated.e2e.ts",
        test: "from sign-up to a paired runner: an owner and a member work across the areas with an agent",
      },
    ],
  },
  {
    journey: 27,
    name: "Notifications and the installable app",
    status: "partial",
    by: [
      {
        file: "inbox.e2e.ts",
        test: "a mention arrives in the inbox; opening it reads it and snoozing it mutes it",
      },
      { file: "inbox.e2e.ts", test: "a channel muted in the preferences stays muted" },
      {
        file: "inbox.e2e.ts",
        test: "manifest, service worker, and push notification preferences are served and wired",
      },
    ],
    missing:
      "A reaction notification, a direct link, and real browser Web Push delivery (headless Playwright verifies manifest, service worker, and persisted push preferences only).",
    rest: "#164",
  },
  {
    journey: 28,
    name: "Every route opens",
    status: "covered",
    by: [
      {
        file: "routes.e2e.ts",
        test: "every declared route, settings section, and redirect opens cleanly",
      },
    ],
  },
  {
    journey: 29,
    name: "Search with sources",
    status: "partial",
    by: [{ file: "files.e2e.ts", test: "search: find a document by a word inside it and open it" }],
    missing: "A PDF's extracted text, a phrase from a later page, and asking with sources.",
    rest: "#161",
  },
  {
    journey: 30,
    name: "Editing a wiki page and its history",
    status: "covered",
    by: [
      {
        file: "wiki-notion.e2e.ts",
        test: "floating PageToc, live inline comments on repeated word (#111), non-overlapping side panel (#348), PageStatusStrip, and History diff + restore",
      },
    ],
  },
  {
    journey: 31,
    name: "A wiki vault in and out",
    status: "covered",
    by: [
      {
        file: "wiki.e2e.ts",
        test: "a wiki vault imports from a zip and exports back with its pages intact",
      },
    ],
  },
];
