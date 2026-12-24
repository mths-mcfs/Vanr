// The client's surface against the route table: every method in the table exists here with the same verb
// and path, nothing exists here that the table doesn't list (or that isn't a listed, reasoned exception),
// and each method really calls that verb and path.
import { describe, expect, test } from "bun:test";
import { endpoints } from "../src/api/index.ts";
import type { ArgsOf } from "../src/client.ts";
import { createClient } from "../src/client.ts";
import { pathParamNames } from "../src/endpoint.ts";
import table from "./route-table.json";

type Row = { name: string; verb: string; path: string };

/**
 * Divergences approved by the orchestrator: route-table.json already carries the corrected row for each of
 * these, while vocab.json (the table it was copied from) still has the old one until it is fixed.
 */
const APPROVED_DIVERGENCES: Record<string, string> = {
  uploadFile: "was listFileFiles with GET; it uploads one file as multipart and the server route is POST",
  uploadFileVersion: "was GET; it uploads a new version as multipart and the server route is POST",
  getIssueBySeq: "was the by-number route; the vocabulary pair renames the issue number to issueSeq",
};

/** Methods the table doesn't have, for routes the server has (approved by the orchestrator). */
const EXTRAS: Record<string, string> = {
  deleteChannelMemberPerson:
    "removes a person from a channel (the table only has the agent half of this route pair)",
  setWikiPageAccess: "who reads a wiki page (per-page access, P4); the route came after the table",
  getWikiPageAnnotations: "a wiki page's comments and proposals (P4); the route came after the table",
  createWikiPageComment: "a comment on a passage of a wiki page (P4); the route came after the table",
  resolveWikiAnnotation: "resolves a wiki comment thread (P4); the route came after the table",
  reopenWikiAnnotation: "opens a resolved wiki comment thread again (P4); the route came after the table",
  deleteWikiAnnotation: "deletes a wiki comment and its replies (P4); the route came after the table",
  decideWikiAnnotation:
    "accepts or rejects the changes of a wiki proposal (P4); the route came after the table",
  getWikiPageProvenance:
    "per-block and per-line human vs agent authorship provenance for a wiki page (#228 PR-3C); the route came after the table",
  getWikiGitConfig:
    "workspace admin-only wiki Git sync configuration and status (#228 PR-3C); the route came after the table",
  setWikiGitConfig:
    "configures workspace wiki Git sync remote and encrypted token (#228 PR-3C); the route came after the table",
  deleteWikiGitConfig:
    "removes workspace wiki Git sync configuration and stored token (#228 PR-3C); the route came after the table",
  syncWikiGit:
    "triggers a manual ACL-bound SSRF-guarded wiki Git sync (#228 PR-3C); the route came after the table",
  favoriteWikiPage: "adds a wiki page to the current user's personal favorites (#392 PR 2a); after the table",
  unfavoriteWikiPage:
    "removes a wiki page from the current user's personal favorites (#392 PR 2a); after the table",
  applyWikiTemplate: "applies a workspace template to an empty wiki page (#392 PR 2a); after the table",
  searchWikiMentions: "searches active reader-visible wiki mention candidates (#392 PR 9a); after the table",
  resolveWikiMentions:
    "resolves a batch of opaque wiki mentions against the current reader's ACL (#392 PR 9a); after the table",
  createBaseTableAggregate: "a base's totals for its chart (#204); the route came after the table",
  importBaseXlsx: "creates a base from a raw binary XLSX upload (#228 PR-3E); the route came after the table",
  importBaseTableXlsx:
    "imports a raw binary XLSX upload into a base table (#228 PR-3E); the route came after the table",
  exportBaseTableXlsx:
    "downloads a base table as a binary XLSX workbook (#228 PR-3E); the route came after the table",
  voteDebate: "a person's vote in a debate, apart from the agents' (P28); the route came after the table",
  takeDebateRole:
    "a person takes or leaves a seat and role at a debate (P28); the route came after the table",
  vetoDebate: "vetoes a debate's verdict with a reason (P28); the route came after the table",
  proposeDebateDestination:
    "proposes a wiki page or an issue from a debate's verdict (P28); the route came after the table",
  approveDebateDestination:
    "creates a proposed destination on the host's approval (P28); the route came after the table",
  refuseDebateDestination: "refuses a proposed destination (P28); the route came after the table",
  answerConnectorTask:
    "answers the questions an MCP server asked during a tool call (P30); the route came after the table",
  cancelConnectorTask: "cancels a long MCP task (P30); the route came after the table",
  getAgentMailInbox: "the agent's own mailbox and its mail (P30); the route came after the table",
  createAgentMailInbox: "creates the agent's own mailbox (P30); the route came after the table",
  deleteAgentMailInbox: "removes the agent's own mailbox (P30); the route came after the table",
  listMcpTokens: "the person's tokens for the product's MCP server (P30); the route came after the table",
  createMcpToken: "creates a token for the product's MCP server (P30); the route came after the table",
  revokeMcpToken: "revokes a token for the product's MCP server (P30); the route came after the table",
  getCalendarProposal: "one agent's calendar proposal, for its card (P32); the route came after the table",
  listCalendarEventChanges: "who changed a calendar event, with undo (P32); the route came after the table",
  getCalendarFeed: "the person's outgoing ICS feed (P32); the route came after the table",
  createCalendarFeed: "makes or replaces the person's ICS feed (P32); the route came after the table",
  revokeCalendarFeed: "turns the person's ICS feed off (P32); the route came after the table",
  listOutsideCalendars: "the person's outside calendars, read as busy (P32); the route came after the table",
  addOutsideCalendar: "adds an outside ICS calendar (P32); the route came after the table",
  refreshOutsideCalendar: "reads an outside calendar again (P32); the route came after the table",
  deleteOutsideCalendar: "removes an outside calendar (P32); the route came after the table",
  getGoogleCalendar: "the person's Google Calendar link (P32); the route came after the table",
  connectGoogleCalendar: "starts linking Google Calendar (P32); the route came after the table",
  syncGoogleCalendar: "syncs Google Calendar now (P32); the route came after the table",
  disconnectGoogleCalendar: "unlinks Google Calendar (P32); the route came after the table",
  skipRoutineRun: "skips one future run of a routine, or undoes it (P32); the route came after the table",
  saveRoutineDraft: "saves a routine's draft (P29); the route came after the table",
  discardRoutineDraft: "discards a routine's draft (P29); the route came after the table",
  publishRoutineDraft:
    "publishes a routine's draft as its next version (P29); the route came after the table",
  listRoutineVersions: "a routine's published versions (P29); the route came after the table",
  getRoutineVersion: "one routine version at any age (P29); the route came after the table",
  restoreRoutineVersion:
    "publishes an older version of a routine again (P29); the route came after the table",
  testRoutine:
    "a test run of a routine, writes recorded as what they would do (P29); the route came after the table",
  replayRoutineRun: "runs a routine again with a run's payload (P29); the route came after the table",
  editMessage:
    "edits one's own message without calling the agent again (P34); the route came after the table",
  deleteMessage: "deletes a message and leaves its mark (P34); the route came after the table",
  steerMessage: "sends a queued message into the live run now (P34); the route came after the table",
  muteThreadAgent: "mutes an agent in a thread (P34); the route came after the table",
  unmuteThreadAgent: "unmutes an agent in a thread (P34); the route came after the table",
  recapChannel: "a recap of a channel or thread with its sources (P34); the route came after the table",
  listChannelDrafts: "the agent's drafts only the requester sees (P34); the route came after the table",
  postDraft: "posts an agent's draft as its message (P34); the route came after the table",
  discardDraft: "discards an agent's draft (P34); the route came after the table",
  getPrivateDrafts:
    "how many private drafts an agent writes for others, for its owner and admins (P34, A27); after the table",
  stopPrivateDrafts:
    "stops an agent's private drafts for others without showing them (P34, A27); after the table",
  getRunTerminal: "live interactive terminal status and controller lease for a run (#228); after the table",
  checkRunTerminal:
    "checks live interactive terminal status with a tab leaseId in the JSON body (#228); after the table",
  takeoverRunTerminal:
    "acquires or releases keyboard control of a live interactive terminal (#228); after the table",
  sendRunTerminalInput: "sends keyboard input to an active interactive terminal (#228); after the table",
  resizeRunTerminal: "resizes an active interactive terminal PTY (#228); after the table",
  streamRunTerminal:
    "streams ephemeral post-input live terminal output to the active controller (#228); after the table",
  listDeskBridges: "lists Atendimento external bridges for admins (#228 PR-3H-1); after the table",
  createDeskBridge: "creates an Atendimento external bridge for admins (#228 PR-3H-1); after the table",
  updateDeskBridge: "updates an Atendimento external bridge for admins (#228 PR-3H-1); after the table",
  deleteDeskBridge: "deletes an Atendimento external bridge for admins (#228 PR-3H-1); after the table",
  testDeskBridge: "tests connectivity for an Atendimento bridge (#228 PR-3H-1); after the table",
  rotateDeskBridgeSecret:
    "rotates webhook/verify secrets of an Atendimento bridge (#228 PR-3H-1); after the table",
  pauseDeskBridge: "pauses an Atendimento bridge (#228 PR-3H-1); after the table",
  resumeDeskBridge: "resumes an Atendimento bridge (#228 PR-3H-1); after the table",
  listDeskConversations: "lists Atendimento external conversations (#228 PR-3H-1); after the table",
  getDeskConversation: "reads one Atendimento external conversation (#228 PR-3H-1); after the table",
  updateDeskConversation:
    "updates status, assignment, or auto-reply override (#228 PR-3H-1); after the table",
  listDeskMessages:
    "lists messages and internal notes in an Atendimento conversation (#228 PR-3H-1); after the table",
  createDeskMessage:
    "sends an outbound reply or internal note in Atendimento (#228 PR-3H-1); after the table",
  retryDeskMessage: "retries a failed outbound Atendimento message (#228 PR-3H-1); after the table",
  createDeskDraft:
    "generates an agent draft reply in Atendimento without sending (#228 PR-3H-1); after the table",
  getDeskSectorResources:
    "the FAQ pages, member calendars and reachable Bases of a desk bridge's sector (#253 PR-C5); after the table",
  listProjects: "lists visible projects with open task counts and statuses (#393 PR-3); after the table",
  createProject: "creates a project with default statuses (#393 PR-3); after the table",
  getProject: "reads one visible project with its statuses and open task count (#393 PR-3); after the table",
  updateProject:
    "updates a project's metadata, visibility, sector or archive state (#393 PR-3); after the table",
  deleteProject: "deletes an empty project (#393 PR-3); after the table",
  listProjectMembers: "lists members of a project (#393 PR-3); after the table",
  addProjectMember: "adds or updates a member on a project (#393 PR-3); after the table",
  updateProjectMember: "changes a project member's role (#393 PR-3); after the table",
  removeProjectMember: "removes a member from a project (#393 PR-3); after the table",
  listProjectStatuses: "lists custom statuses of a project (#393 PR-3); after the table",
  createProjectStatus: "creates a custom status on a project (#393 PR-3); after the table",
  updateProjectStatus: "updates a custom status on a project (#393 PR-3); after the table",
  deleteProjectStatus:
    "deletes a custom status on a project and remaps its tasks (#393 PR-3); after the table",
  listIssueChecklists: "lists named checklists and items of a task (#393 PR-4); after the table",
  createIssueChecklist: "creates a named checklist on a task (#393 PR-4); after the table",
  updateIssueChecklist: "updates a named checklist on a task (#393 PR-4); after the table",
  deleteIssueChecklist: "deletes a named checklist on a task (#393 PR-4); after the table",
  createIssueChecklistItem: "adds an item to a task checklist (#393 PR-4); after the table",
  updateIssueChecklistItem: "updates an item in a task checklist (#393 PR-4); after the table",
  deleteIssueChecklistItem: "deletes an item from a task checklist (#393 PR-4); after the table",
  listWorkTags: "lists workspace and visible project tags (#393 PR-4); after the table",
  createWorkTag: "creates a structured tag in a workspace or project (#393 PR-4); after the table",
  deleteWorkTag: "deletes a structured tag (#393 PR-4); after the table",
  listIssueLinks: "lists ACL-filtered Wiki, Base, row and URL links on a task (#393 PR-5); after the table",
  createIssueLink: "creates an ACL-verified link on a task (#393 PR-5); after the table",
  deleteIssueLink: "deletes a link from a task (#393 PR-5); after the table",
  removeCommentAttachment:
    "unlinks one file attachment from a task comment without deleting the Drive file (#393 PR-5); after the table",
  getMyWork: "lists the signed-in person's open tasks bucketed by due date (#393 PR-6); after the table",
  bulkUpdateIssues: "applies one atomic update to up to 100 tasks (#393 PR-6); after the table",
  listWorkTemplates: "lists workspace and visible project templates (#393 PR-6); after the table",
  createWorkTemplate: "creates a reusable project or task template (#393 PR-6); after the table",
  updateWorkTemplate: "updates a reusable project or task template (#393 PR-6); after the table",
  deleteWorkTemplate: "deletes a reusable project or task template (#393 PR-6); after the table",
  applyWorkTemplate: "atomically applies a project or task template (#393 PR-6); after the table",
};

const rows: Row[] = table.methods;

test("required query fields and true-only thread filters remain required in public types", () => {
  // @ts-expect-error q is required
  const search: ArgsOf<"getWikiSearch"> = { workspaceId: "w" };
  // @ts-expect-error the server accepts true or absence
  const mine: ArgsOf<"listThreads"> = { workspaceId: "w", query: { mine: false } };
  // @ts-expect-error the channel route has the same filter constraint
  const action: ArgsOf<"listChannelThreads">["query"] = { actionNeeded: false };
  const optional: ArgsOf<"listThreads"> = { workspaceId: "w" };
  const filters: ArgsOf<"listChannelThreads">["query"] = { mine: true, actionNeeded: true };
  expect([search, mine, action, optional, filters]).toHaveLength(5);
});

describe("route table", () => {
  test("every approved divergence is a row of the table", () => {
    const names = new Set(rows.map((r) => r.name));
    expect(Object.keys(APPROVED_DIVERGENCES).filter((n) => !names.has(n))).toEqual([]);
    expect(Object.keys(EXTRAS).filter((n) => names.has(n))).toEqual([]);
  });

  test("every method in the table exists with its verb and path", () => {
    const byName = new Map(Object.entries(endpoints));
    const wrong: string[] = [];
    for (const row of rows) {
      const ep = byName.get(row.name);
      if (!ep) wrong.push(`missing ${row.name}`);
      else if (ep.verb !== row.verb || ep.path !== row.path)
        wrong.push(`${row.name}: ${ep.verb} ${ep.path} != ${row.verb} ${row.path}`);
    }
    expect(wrong).toEqual([]);
    expect(rows.length).toBe(481);
  });

  test("the client has nothing the table (or the exceptions) doesn't list", () => {
    const listed = new Set([...rows.map((r) => r.name), ...Object.keys(EXTRAS)]);
    expect(Object.keys(endpoints).filter((name) => !listed.has(name))).toEqual([]);
    expect(Object.keys(endpoints).length).toBe(rows.length + Object.keys(EXTRAS).length);
  });

  test("each method sends its verb to its path", async () => {
    const seen: { method: string; url: string }[] = [];
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url, init) => {
        seen.push({ method: init.method ?? "GET", url });
        return new Response(null, { status: 599 });
      },
    });
    for (const [name, ep] of Object.entries(endpoints)) {
      const args: Record<string, unknown> = {};
      for (const p of pathParamNames(ep.path)) args[p] = `${p}-1`;
      if (ep.send === "bytes") args.body = new Blob(["x"]);
      seen.length = 0;
      await client.call(name as keyof typeof endpoints, args as never).catch(() => {});
      const expected = ep.path.split("?")[0]?.replace(/:(\w+)/g, (_, p: string) => `${p}-1`);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe(ep.verb);
      expect(new URL(seen[0]?.url ?? "").pathname).toBe(expected ?? "");
    }
  });
});

test("BaseImportResult keeps skippedCells from CSV and XLSX import answers", async () => {
  const table = {
    id: "dbt_1",
    databaseId: "db_1",
    name: "Sales",
    titlePropId: "p_name",
    schemaVersion: 1,
    defs: [{ id: "p_name", name: "Name", type: "text" as const }],
    formulaErrors: {},
    recalc: { done: 0, pending: false, version: 0 },
  };
  const skippedCells = [
    { row: 3, column: "Amount", reason: "invalid" },
    { row: 5, column: "Amount", reason: "invalid" },
  ];
  const client = createClient({
    baseUrl: "http://vanr.test",
    fetch: async () => Response.json({ created: 1, skipped: 2, skippedCells, addedProps: [], table }),
  });
  const csv = await client.api.importBaseTable({
    workspaceId: "ws_1",
    baseId: "db_1",
    tableId: "dbt_1",
    body: { csv: "Name,Amount\nGood,2\nBad,nope\n" },
  });
  expect(csv.skippedCells).toEqual(skippedCells);
  const xlsx = await client.api.importBaseTableXlsx({
    workspaceId: "ws_1",
    baseId: "db_1",
    tableId: "dbt_1",
    body: new Blob([new Uint8Array([1, 2, 3])]),
  });
  expect(xlsx.skippedCells).toEqual(skippedCells);
});
