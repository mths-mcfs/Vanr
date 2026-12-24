import { isIP } from "node:net";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { memoryTxWriter } from "./agent-memory";
import { registerArchivedAgentGuard } from "./agents";
import type { AppDeps, AppEnv, Ctx } from "./context";
import { errorBody, HttpError } from "./http";
import { redactDeskWebhookPath, resolveVerifiedClientAddress } from "./integrations/desk-bridges";
import { log } from "./logger";
import { builderCompleter } from "./processes/completer";
import { registerAccount } from "./routes/account";
import { registerAgentLab } from "./routes/agent-lab";
import { registerAgents } from "./routes/agents";
import { registerAssignments } from "./routes/assignments";
import { registerBases } from "./routes/bases";
import { registerCalendar } from "./routes/calendar";
import { registerChat } from "./routes/chat";
import { registerConnectors } from "./routes/connectors";
import { registerControl } from "./routes/control";
import { registerConversation } from "./routes/conversation";
import { registerDebates } from "./routes/debates";
import { registerDecisions } from "./routes/decisions";
import { registerDesk, registerDeskWebhooks } from "./routes/desk";
import { registerDrive } from "./routes/drive";
import { registerDriveUploads } from "./routes/drive-upload";
import { registerIntegrations } from "./routes/integrations";
import { registerInvitations } from "./routes/invitations";
import { registerIssueAi } from "./routes/issue-ai";
import { registerIssueFields } from "./routes/issue-fields";
import { registerIssues } from "./routes/issues";
import { registerMcp } from "./routes/mcp";
import { registerMemories } from "./routes/memories";
import { registerNotifications } from "./routes/notifications";
import { registerProcesses } from "./routes/processes";
import { registerProjectExtras } from "./routes/project-extras";
import { registerProjectLinks } from "./routes/project-links";
import { registerProjects } from "./routes/projects";
import { registerPush } from "./routes/push";
import { registerRoutines } from "./routes/routines";
import { registerRunnerRequests } from "./routes/runner-requests";
import { registerRunners } from "./routes/runners";
import { registerSearch } from "./routes/search";
import { registerSectors } from "./routes/sectors";
import { registerSkills } from "./routes/skills";
import { registerThreads } from "./routes/threads";
import { registerWaitlist } from "./routes/waitlist";
import { registerWiki } from "./routes/wiki";
import { registerWorkProductivity } from "./routes/work-productivity";
import { registerWorkspaces } from "./routes/workspaces";
import { type FirstUserPlace, type SignupQueueLimits, signupGate } from "./signup-queue";
import { createStatic } from "./static";
import { wikiTxWriter } from "./wiki-official";
import { registerWorkspaceScope } from "./workspace-scope";

/** Paths that accept multipart (a file upload to the Drive). Every other write is JSON only. */
const MULTIPART = [/\/files\/files$/, /\/files\/[^/]+\/files$/, /\/wiki\/import\/vault$/];
/**
 * Auth paths whose request may create a user: email sign-up, social sign-in with an ID token and the OAuth
 * callbacks (the first social login creates the user).
 */
const CREATES_USER = /^\/api\/auth\/(sign-up\/|sign-in\/social$|callback\/|oauth2\/callback\/)/;
/** A part of a chunked upload: raw bytes. A form from another site doesn't send that type without a preflight. */
const RAW_PART = /\/files\/uploads\/[^/]+$/;
/** Binary XLSX uploads for Bases: raw bytes only (a cross-site HTML form cannot send these types without preflight). */
const RAW_XLSX = /^\/api\/v1\/workspaces\/[^/]+\/bases(?:\/[^/]+\/tables\/[^/]+)?\/import\.xlsx$/;
const isRawXlsxType = (type: string) =>
  /^application\/(?:octet-stream|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet)(?:\s*;|$)/i.test(
    type,
  );
/**
 * The signed webhooks: they authenticate by their secret's signature, never by the session cookie, and read the body
 * as text, so any content-type is a sender's choice and not a CSRF risk.
 */
const SIGNED_HOOK = /^\/api\/v1\/(?:hooks|webhooks\/bridges)\//;

function sanitizeAuthRequest(c: Ctx): Request {
  const headers = new Headers(c.req.raw.headers);
  const clientIp = resolveVerifiedClientAddress(
    c.env?.remoteAddress,
    { xForwardedFor: headers.get("x-forwarded-for"), xRealIp: headers.get("x-real-ip") },
    c.get("deps").config.trustedProxies,
  );
  headers.delete("x-forwarded-for");
  headers.delete("x-real-ip");
  if (isIP(clientIp)) headers.set("x-forwarded-for", clientIp);
  return new Request(c.req.raw, { headers });
}

export function createApp(
  deps: AppDeps,
  opts: { firstUser: FirstUserPlace; signupQueue: SignupQueueLimits },
) {
  const app = new Hono<AppEnv>();
  const serveStatic = createStatic(deps.config.webDist);

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(errorBody(err.code, err.message, err.params), err.status);
    log.error("request.failed", { path: redactDeskWebhookPath(c.req.path), method: c.req.method, err });
    return c.json(errorBody("internal", "Internal error"), 500);
  });

  app.use("*", async (c, next) => {
    c.set("deps", deps);
    c.set("user", null);
    c.set("sessionId", null);
    c.set("member", null);
    await next();
  });

  // Better Auth answers at /api/auth/* in its own format. With closed sign-up, the requests that may
  // create a user pass the sign-up gate (signup-queue.ts): on a new installation, deciding that a person is
  // the first user and creating them is one step. With open sign-up, and for a sign-in, nothing waits.
  const gate = signupGate(deps, opts.signupQueue, opts.firstUser);
  app.on(["GET", "POST"], "/api/auth/*", (c) => {
    const req = sanitizeAuthRequest(c);
    return !deps.config.signupOpen && CREATES_USER.test(c.req.path) ? gate(req) : deps.auth.handler(req);
  });

  app.get("/api/v1/health", async (c) => {
    let database = "ok";
    try {
      await deps.db.execute(sql`select 1`);
    } catch {
      database = "error";
    }
    return c.json({
      status: "ok",
      version: deps.config.version,
      edition: deps.config.edition,
      database,
      modules: [],
      // A first user's INSERT that the database hasn't answered for too long holds sign-up closed.
      signup: opts.firstUser.health(opts.signupQueue.stuckInsertMs),
    });
  });

  // Writes are JSON only: a form from another site cannot send application/json (CSRF).
  app.use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const type = c.req.header("content-type") ?? "";
      const multipartOk =
        MULTIPART.some((re) => re.test(c.req.path)) && type.startsWith("multipart/form-data");
      const rawOk =
        (method === "PUT" && RAW_PART.test(c.req.path) && type.startsWith("application/octet-stream")) ||
        (method === "POST" && RAW_XLSX.test(c.req.path) && isRawXlsxType(type));
      if (
        !type.startsWith("application/json") &&
        !multipartOk &&
        !rawOk &&
        !SIGNED_HOOK.test(c.req.path) &&
        !c.req.path.startsWith("/api/auth/")
      ) {
        return c.json(errorBody("unsupported_media_type", "Send JSON (application/json)"), 415);
      }
    }
    await next();
  });

  // Better Auth's session (cookie). App routes that require a login call requireUser. A signed webhook never
  // reads it: the cookie a browser attaches to a cross-site request neither identifies nor renews anything there.
  app.use("/api/v1/*", async (c, next) => {
    if (SIGNED_HOOK.test(c.req.path)) return next();
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (session) {
      c.set("sessionId", session.session.id);
      const u = session.user;
      c.set("user", { id: u.id, name: u.name, email: u.email, image: u.image ?? null });
    }
    await next();
  });

  // Cookie-free signed webhooks are mounted before authenticated workspace routes.
  registerDeskWebhooks(app);

  registerWorkspaceScope(app);
  registerArchivedAgentGuard(app);
  registerWaitlist(app);
  registerAccount(app);
  registerWorkspaces(app);
  registerChat(app);
  registerConversation(app);
  registerThreads(app);
  registerAgents(app);
  registerAgentLab(app);
  registerSkills(app);
  registerMemories(app);
  registerControl(app);
  registerInvitations(app);
  registerNotifications(app);
  registerPush(app);
  registerDriveUploads(app);
  registerDrive(app);
  registerWiki(app);
  registerBases(app);
  registerIssueAi(app);
  registerIssues(app);
  registerIssueFields(app);
  registerProjects(app);
  registerProjectExtras(app);
  registerProjectLinks(app);
  registerWorkProductivity(app);
  registerCalendar(app);
  registerDebates(app);
  registerRoutines(app);
  registerSearch(app);
  registerConnectors(app);
  registerMcp(app);
  registerIntegrations(app);
  registerDesk(app);
  registerRunners(app);
  registerRunnerRequests(app);
  registerAssignments(app);
  registerSectors(app);
  registerProcesses(app, { motor: () => deps.processes ?? null, completer: builderCompleter(() => deps) });
  registerDecisions(app, { wiki: wikiTxWriter(deps), memory: memoryTxWriter(deps) });

  app.all("/api/*", (c) =>
    c.json(
      errorBody("route_not_found", `No route for ${c.req.method} ${redactDeskWebhookPath(c.req.path)}`),
      404,
    ),
  );
  app.get("*", (c) => serveStatic(c.req.path));

  return app;
}
