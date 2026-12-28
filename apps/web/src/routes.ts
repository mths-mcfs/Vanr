/* Route table owned by the shell; areas fill reserved route IDs via src/areas/<area>/module.ts. */

export const AREAS = [
  "account",
  "shell",
  "chat",
  "desk",
  "agents",
  "wiki",
  "files",
  "work",
  "debates",
  "control",
  "sectors",
  "processes",
  "decisions",
] as const;
export type Area = (typeof AREAS)[number];

export type Access = "public" | "guest" | "session" | "member";

type RouteSpec = { readonly path: string; readonly area: Area; readonly access: Access };

export const WORKSPACE_PREFIX = "/workspace/$workspaceId";

const account = <P extends string>(path: P, access: Exclude<Access, "member">) =>
  ({ path, area: "account", access }) as const;
const inWorkspace = <P extends string, A extends Area>(path: P, area: A) =>
  ({
    path: `${WORKSPACE_PREFIX}${path}` as `${typeof WORKSPACE_PREFIX}${P}`,
    area,
    access: "member",
  }) as const;

export const ROUTES = {
  root: account("/", "public"),
  login: account("/login", "guest"),
  signup: account("/signup", "guest"),
  forgotPassword: account("/forgot-password", "guest"),
  resetPassword: account("/reset-password", "public"),
  verifyEmail: account("/verify-email", "public"),
  invitation: account("/invite/$token", "public"),
  onboarding: account("/onboarding", "session"),
  runnerPairing: { path: "/connect", area: "agents", access: "session" },

  home: inWorkspace("", "shell"),
  notifications: inWorkspace("/notifications", "shell"),
  notificationSettings: inWorkspace("/notifications/settings", "shell"),
  search: inWorkspace("/search", "files"),
  settings: inWorkspace("/settings/$section", "shell"),

  channel: inWorkspace("/channel/$channelId", "chat"),
  dmPerson: inWorkspace("/dm/person/$userId", "chat"),
  threads: inWorkspace("/threads", "chat"),
  thread: inWorkspace("/threads/$threadId", "chat"),
  principal: inWorkspace("/agent", "chat"),
  principalThread: inWorkspace("/agent/$threadId", "chat"),

  desk: inWorkspace("/desk", "desk"),
  deskConversation: inWorkspace("/desk/$conversationId", "desk"),

  agent: inWorkspace("/agents/$agentId", "agents"),
  agentMemory: inWorkspace("/agents/$agentId/memory", "agents"),
  skills: inWorkspace("/skills", "agents"),
  runner: inWorkspace("/settings/runners/$runnerId", "agents"),

  wiki: inWorkspace("/wiki", "wiki"),
  wikiPage: inWorkspace("/wiki/$pageId", "wiki"),

  files: inWorkspace("/files", "files"),
  bases: inWorkspace("/bases", "files"),
  base: inWorkspace("/bases/$baseId", "files"),
  baseRow: inWorkspace("/bases/$baseId/rows/$rowId", "files"),

  myWork: inWorkspace("/my-work", "work"),
  assignments: inWorkspace("/assignments", "work"),
  assignment: inWorkspace("/assignments/$assignmentId", "work"),
  issues: inWorkspace("/issues", "work"),
  issue: inWorkspace("/issues/$issueSeq", "work"),
  project: inWorkspace("/projects/$projectId", "work"),
  routines: inWorkspace("/routines", "work"),
  calendar: inWorkspace("/calendar", "work"),

  debates: inWorkspace("/debates", "debates"),
  debate: inWorkspace("/debates/$debateId", "debates"),

  approvals: inWorkspace("/approvals", "control"),
  proposals: inWorkspace("/proposals", "control"),
  pluginView: inWorkspace("/plugins/$pluginId", "control"),

  sectors: inWorkspace("/sectors", "sectors"),
  sector: inWorkspace("/sectors/$sectorId", "sectors"),

  processes: inWorkspace("/processes", "processes"),
  process: inWorkspace("/processes/$processId", "processes"),
  processRun: inWorkspace("/processes/$processId/runs/$runId", "processes"),

  decisions: inWorkspace("/decisions", "decisions"),
  decision: inWorkspace("/decisions/$decisionId", "decisions"),
} as const satisfies Record<string, RouteSpec>;

export type RouteId = keyof typeof ROUTES;
export const ROUTE_IDS = Object.keys(ROUTES) as RouteId[];

export type RouteIdOf<A extends Area> = {
  [Id in RouteId]: (typeof ROUTES)[Id]["area"] extends A ? Id : never;
}[RouteId];

type ParamNames<Path extends string> = Path extends `${string}$${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? Name | ParamNames<`/${Tail}`>
    : Rest
  : never;

export type ParamsOf<Id extends RouteId> = { [Name in ParamNames<(typeof ROUTES)[Id]["path"]>]: string };

export const SETTINGS_SECTIONS = {
  general: "shell",
  profile: "shell",
  members: "shell",
  storage: "shell",
  agent: "agents",
  providers: "agents",
  runners: "agents",
  connectors: "control",
  plugins: "control",
  "data-sources": "control",
  bridges: "desk",
  access: "control",
  usage: "control",
  mcp: "control",
} as const satisfies Record<string, Area>;
export type SettingsSection = keyof typeof SETTINGS_SECTIONS;

type Redirect = {
  readonly from: string;
  readonly to: string;
  readonly toThread?: string;
};

export const REDIRECTS: readonly Redirect[] = [
  { from: `${WORKSPACE_PREFIX}/settings`, to: `${WORKSPACE_PREFIX}/settings/general` },
  { from: `${WORKSPACE_PREFIX}/members`, to: `${WORKSPACE_PREFIX}/settings/members` },
  { from: `${WORKSPACE_PREFIX}/agents`, to: ROUTES.principal.path },
  { from: `${WORKSPACE_PREFIX}/agents/new`, to: ROUTES.principal.path },
  {
    from: `${WORKSPACE_PREFIX}/dm/agent/$agentId`,
    to: ROUTES.principal.path,
    toThread: ROUTES.principalThread.path,
  },
];

const PARAM = /\$([A-Za-z][A-Za-z0-9]*)/g;

export function paramNames(path: string): string[] {
  return [...path.matchAll(PARAM)].map((match) => match[1] ?? "");
}

type Search = Record<string, string | number | boolean | undefined>;

export function fillPath(path: string, params: Record<string, string>, search?: Search): string {
  const filled = path.replace(PARAM, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === "") throw new Error(`route parameter "${name}" is missing`);
    return encodeURIComponent(value);
  });
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(search ?? {})) {
    if (value !== undefined) query.set(key, String(value));
  }
  const text = query.toString();
  return `${filled === "" ? "/" : filled}${text === "" ? "" : `?${text}`}`;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function isThreadId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

export function redirectDestination(
  redirect: Redirect,
  params: Record<string, string>,
  search: Record<string, unknown>,
): { to: string; params: Record<string, string> } {
  const thread = search.thread;
  const threaded = redirect.toThread !== undefined && isThreadId(thread);
  const to = threaded ? (redirect.toThread ?? redirect.to) : redirect.to;
  const known: Record<string, string> = threaded ? { ...params, threadId: thread } : params;
  return { to, params: Object.fromEntries(paramNames(to).map((name) => [name, known[name] ?? ""])) };
}

export function href<Id extends RouteId>(id: Id, params: ParamsOf<Id>, search?: Search): string {
  return fillPath(ROUTES[id].path, params, search);
}
