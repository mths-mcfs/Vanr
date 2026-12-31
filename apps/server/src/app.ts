import { isIP } from "node:net";
import { schema } from "@vanr/engine/db";
import { inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { routePath } from "hono/route";
import { registerArchivedAgentGuard } from "./agents";
import type { LeaderRole } from "./cluster/leader";
import type { AppDeps, AppEnv, Ctx } from "./context";
import { errorBody, HttpError } from "./http";
import { redactDeskWebhookPath, resolveVerifiedClientAddress } from "./integrations/desk-bridges";
import { runWithLogContext, sanitizeRequestId } from "./log-context";
import { log } from "./logger";
import { memoryTxWriter } from "./memory/agent-memory";
import {
  metrics as defaultMetrics,
  isMetricsAuthorized,
  type MetricsRegistry,
  OTHER_ROUTE_LABEL,
} from "./metrics";
import { registerPluginApi } from "./plugins/api-gateway";
import { builderCompleter } from "./processes/completer";
import { registerAccount } from "./routes/account";
import { registerAgentLab } from "./routes/agent-lab";
import { registerAgents } from "./routes/agents";
import { registerAiAccounts } from "./routes/ai-accounts";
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
import { registerPlugins } from "./routes/plugins";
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
import { wikiTxWriter } from "./wiki/official";
import { registerWorkspaceScope } from "./workspace-scope";

const MULTIPART = [/\/files\/files$/, /\/files\/[^/]+\/files$/, /\/wiki\/import\/vault$/];
const CREATES_USER = /^\/api\/auth\/(sign-up\/|sign-in\/social$|callback\/|oauth2\/callback\/)/;
const RAW_PART = /\/files\/uploads\/[^/]+$/;
const RAW_XLSX = /^\/api\/v1\/workspaces\/[^/]+\/bases(?:\/[^/]+\/tables\/[^/]+)?\/import\.xlsx$/;
const isRawXlsxType = (type: string) =>
  /^application\/(?:octet-stream|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet)(?:\s*;|$)/i.test(
    type,
  );
const SIGNED_HOOK = /^\/api\/v1\/(?:hooks|webhooks\/bridges)\//;
const PLUGIN_API = /^\/api\/v1\/plugin-api(?:\/|$)/;

function sanitizeAuthRequest(c: Ctx): Request {
  const headers = new Headers(c.req.raw.headers);
  const clientIp = resolveVerifiedClientAddress(
    c.env?.remoteAddress,
    { xForwardedFor: headers.get("x-forwarded-for"), xRealIp: null },
    c.get("deps").config.trustedProxies,
  );
  headers.delete("x-forwarded-for");
  headers.delete("x-real-ip");
  if (isIP(clientIp)) headers.set("x-forwarded-for", clientIp);
  return new Request(c.req.raw, { headers });
}

export type ReadinessState = "starting" | "ready" | "draining" | "stopped";

export interface ReadinessInfo {
  state: ReadinessState;
  role: LeaderRole;
}

export interface CreateAppOptions {
  firstUser: FirstUserPlace;
  signupQueue: SignupQueueLimits;
  readiness?: () => ReadinessInfo;
  metrics?: MetricsRegistry;
}

function wantsJsonMetrics(format: string | undefined, accept: string | undefined): boolean {
  if (format === "json") return true;
  if (!accept) return false;
  let jsonQ = -1;
  let textQ = -1;
  for (const raw of accept.toLowerCase().split(",")) {
    const part = raw.trim();
    const match = /;\s*q\s*=\s*([0-9.]+)/.exec(part);
    const q = match ? Number(match[1]) : 1;
    const weight = Number.isFinite(q) ? q : 1;
    if (part.startsWith("application/json")) jsonQ = Math.max(jsonQ, weight);
    else if (part.startsWith("text/plain")) textQ = Math.max(textQ, weight);
  }
  return jsonQ > 0 && jsonQ > textQ;
}

export function createApp(deps: AppDeps, opts: CreateAppOptions) {
  const app = new Hono<AppEnv>();
  const serveStatic = createStatic(deps.config.webDist);
  const readiness = opts.readiness ?? (() => ({ state: "ready" as const, role: "leader" as const }));
  const registry = opts.metrics ?? defaultMetrics;

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(errorBody(err.code, err.message, err.params), err.status);
    log.error("request.failed", { path: redactDeskWebhookPath(c.req.path), method: c.req.method, err });
    return c.json(errorBody("internal", "Internal error"), 500);
  });

  app.use("*", async (c, next) => {
    const requestId = sanitizeRequestId(c.req.header("x-request-id"));
    c.header("X-Request-Id", requestId);
    const started = performance.now();
    try {
      await runWithLogContext({ requestId }, () => next());
    } finally {
      if (!c.res.headers.has("x-request-id")) {
        const headers = new Headers(c.res.headers);
        headers.set("X-Request-Id", requestId);
        c.res = new Response(c.res.body, {
          status: c.res.status,
          statusText: c.res.statusText,
          headers,
        });
      }
      const matched = routePath(c);
      const route = !matched || matched === "*" || matched === "/*" ? OTHER_ROUTE_LABEL : matched;
      registry.recordHttpRequest({
        method: c.req.method,
        path: route,
        status: c.res.status,
        durationMs: performance.now() - started,
      });
    }
  });

  app.use("*", async (c, next) => {
    c.set("deps", deps);
    c.set("user", null);
    c.set("sessionId", null);
    c.set("member", null);
    await next();
  });

  // Closed sign-up serializes first-user creation; open sign-up and sign-in bypass the queue.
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
      signup: opts.firstUser.health(opts.signupQueue.stuckInsertMs),
    });
  });

  app.get("/api/v1/ready", async (c) => {
    const before = readiness();
    if (before.state !== "ready") {
      return c.json({ ready: false, reason: before.state, role: before.role, database: "skipped" }, 503);
    }
    try {
      await deps.db.execute(sql`select 1`);
    } catch {
      const after = readiness();
      return c.json({ ready: false, reason: "database_error", role: after.role, database: "error" }, 503);
    }
    const after = readiness();
    if (after.state !== "ready") {
      return c.json({ ready: false, reason: after.state, role: after.role, database: "ok" }, 503);
    }
    return c.json({ ready: true, role: after.role, database: "ok" });
  });

  app.get("/api/v1/metrics", async (c) => {
    const token = deps.config.metricsToken;
    if (!token) {
      return c.json(
        errorBody("route_not_found", `No route for ${c.req.method} ${redactDeskWebhookPath(c.req.path)}`),
        404,
      );
    }
    if (!isMetricsAuthorized(c.req.header("authorization"), token)) {
      return c.json(errorBody("unauthorized", "Unauthorized"), 401);
    }
    const outboxCounts = await deps.db
      .select({ status: schema.outbox.status, n: sql<number>`count(*)::int` })
      .from(schema.outbox)
      .where(inArray(schema.outbox.status, ["pending", "failed"]))
      .groupBy(schema.outbox.status);
    let outboxPending = 0;
    let outboxFailed = 0;
    for (const row of outboxCounts) {
      if (row.status === "pending") outboxPending = Number(row.n) || 0;
      else if (row.status === "failed") outboxFailed = Number(row.n) || 0;
    }
    const gauges = {
      outboxPending,
      outboxFailed,
      activeRuns: deps.runtime.activeRunCount?.() ?? 0,
      runnersConnected: deps.runners.online().length,
      browserSocketsConnected: deps.hub.sockets().length,
    };
    if (wantsJsonMetrics(c.req.query("format"), c.req.header("accept"))) {
      return c.json(registry.snapshot(gauges));
    }
    return new Response(registry.renderPrometheus(gauges), {
      status: 200,
      headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
    });
  });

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

  // Signed webhooks authenticate by signature and never read or renew the session cookie.
  app.use("/api/v1/*", async (c, next) => {
    if (SIGNED_HOOK.test(c.req.path) || PLUGIN_API.test(c.req.path)) return next();
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (session) {
      c.set("sessionId", session.session.id);
      const u = session.user;
      c.set("user", { id: u.id, name: u.name, email: u.email, image: u.image ?? null });
    }
    await next();
  });

  registerDeskWebhooks(app);
  registerPluginApi(app);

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
  registerAiAccounts(app);
  registerAssignments(app);
  registerSectors(app);
  registerProcesses(app, { motor: () => deps.processes ?? null, completer: builderCompleter(() => deps) });
  registerDecisions(app, { wiki: wikiTxWriter(deps), memory: memoryTxWriter(deps) });
  registerPlugins(app);

  app.all("/api/*", (c) =>
    c.json(
      errorBody("route_not_found", `No route for ${c.req.method} ${redactDeskWebhookPath(c.req.path)}`),
      404,
    ),
  );
  app.get("*", (c) => serveStatic(c.req.path));

  return app;
}
