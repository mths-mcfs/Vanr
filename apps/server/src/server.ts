import { join } from "node:path";
import { diskBlobs, memoryBlobs } from "@vanr/engine/blobs";
import { openDb, schema } from "@vanr/engine/db";
import { DEFAULT_MODEL, utilityModel } from "@vanr/engine/models/catalog";
import type { PiProviderKind } from "@vanr/engine/models/pi-provider";
import { PRICES } from "@vanr/engine/models/prices";
import type { ModelProvider } from "@vanr/engine/models/types";
import { createSealer } from "@vanr/engine/seal";
import { count } from "drizzle-orm";
import { createApp } from "./app";
import { createEngine } from "./assignments/motor";
import type { Verifier } from "./assignments/verify";
import { createAuth, type SignupDecision } from "./auth";
import { resumeRecalcs, stopRecalcs } from "./bases/write";
import type { Config } from "./config";
import type { AppDeps, RuntimePort } from "./context";
import { registerDebateWorkflow } from "./debates";
import { purgeTrash } from "./drive";
import { extractPending } from "./drive-extract";
import { bindDurableDeps } from "./durable";
import { DomainEventBus } from "./events/bus";
import { serverSubscribers } from "./events/subscribers";
import { errorBody } from "./http";
import { holdInstanceLock } from "./instance-lock";
import { bindDeskRuntime, stopDeskRuntime } from "./integrations/desk-compiler";
import { createGoogleCalendarApi } from "./integrations/google-calendar";
import { guardedFetch } from "./integrations/net";
import { type GuardedConnector, postgresGuardedConnector } from "./integrations/sql-identity";
import { routedBlobs } from "./integrations/storage";
import { log } from "./logger";
import { createMailer, type Mailer } from "./mailer";
import { createProviderLookup, testModelCheck } from "./models";
import { processExecutors } from "./processes/executors";
import { ProcessMotor, type ProcessMotorOptions } from "./processes/motor";
import { loadVapid, webPushSender } from "./push";
import {
  browserClose,
  browserMessage,
  browserOpen,
  checkBrowserUpgrade,
  REVALIDATE_MS,
  revalidateBrowsers,
} from "./realtime/browser-socket";
import { type BrowserSocket, type BrowserSocketData, Hub } from "./realtime/hub";
import { isTransfer, TRANSFER_IDLE_SECONDS } from "./routes/drive";
import { expireUploads } from "./routes/drive-upload";
import { hasPendingInvite, INVITE_COOKIE } from "./routes/invitations";
import { bindRoutineProcessLaunch, registerRoutineWorkflow } from "./routines";
import { dropAllLiveViews } from "./runners/browser-live";
import { type ComputerProvider, cloudProviderFor } from "./runners/cloud-provider";
import { RunnerHub, type RunnerSocketData } from "./runners/hub";
import { revalidateInterventions } from "./runners/requests";
import { runnerClose, runnerMessage, runnerOpen, runnerSocketData } from "./runners/socket";
import { AgentRuntime } from "./runtime/runtime";
import { backfillSearch, createSearchIndex, searchTick } from "./search-index";
import { sectorBudget } from "./sectors";
import { FirstUserPlace, SIGNUP_QUEUE_LIMITS, type SignupQueueLimits, signupDecision } from "./signup-queue";
import { postgresLedger } from "./usage-ledger";
import {
  createWhiteboardCollab,
  WHITEBOARD_COLLAB_PATH,
  WHITEBOARD_MAX_FRAME,
  type WhiteboardSocketData,
} from "./whiteboard-collab";
import { purgeWikiTrash } from "./wiki";
import {
  COLLAB_PATH,
  type CollabSocketData,
  createWikiCollab,
  MAX_FRAME as WIKI_MAX_FRAME,
} from "./wiki-collab";
import { wikiMarkdown } from "./wiki-md";
import { faqCompiler } from "./wiki-official";

interface StartOptions {
  config: Config;
  /** Tests: emails only in memory. */
  memoryMail?: boolean;
  /** Extra origins Better Auth accepts (e.g. Vite in dev). */
  extraOrigins?: string[];
  now?: () => Date;
  fetchExternal?: typeof fetch;
  /** Tests: the workspaces' databases on a PGlite. */
  sql?: GuardedConnector;
  /** Tests: every agent uses the fake provider, even with a credential saved. */
  forceFakeModels?: boolean;
  /** The single-instance lock's connection dropped with the server up (index.ts ends the process). */
  onInstanceLockLost?: () => void;
  /** Tests: shorter limits for the closed sign-up queue (signup-queue.ts). */
  signupQueue?: Partial<SignupQueueLimits>;
  /** Tests: the inactivity limit of every request (Bun's default is 10 s); the Drive's transfers keep theirs. */
  idleTimeoutSeconds?: number;
  /** Tests: replaces a step of the boot that touches the outside, to break it or hold it. */
  steps?: Partial<BootSteps>;
  /** Tests: shorten the interval between file service cycles. */
  fileServicesMs?: number;
  /** The live wiki: the quiet before the draft publishes itself (default 5 min) and the autosave debounce. */
  wikiIdlePublishMs?: number;
  wikiDebounceMs?: number;
  /** The assignment engine; by default DBOS on Postgres and the in-memory loop on PGlite. */
  engine?: "dbos" | "local";
  /** Tests: the assignments' verifier in place of the model's. */
  assignmentVerifier?: Verifier;
  /**
   * Tests: wraps the agent runtime the server runs on (its methods bound, so a test can spread it and replace
   * one), to script runs the assignment engine or a route waits for.
   */
  runtime?: (port: RuntimePort) => RuntimePort;
  /** Tests: every agent uses this provider (scripted or simulated) in place of the lookup's. */
  modelProvider?: ModelProvider;
  /** Tests: a local server in place of a provider's API, for the workspaces' OpenAI, Google and OpenRouter keys. */
  modelBaseUrls?: Partial<Record<PiProviderKind, string>>;
  /** Tests: a fake cloud machine (the real one, E2B, is locked off until #180). */
  cloud?: ComputerProvider;
  /** The runtime's sweep (waits, notifications, routines, the send queue, reminders); 0 turns the timer off. */
  tickEveryMs?: number;
  /** Tests: the process motor's executors, effect policy, slots or sweep in place of the server's. */
  processes?: Partial<ProcessMotorOptions>;
}

/** The boot's steps that touch the outside: the instance lock, the database and the VAPID keys. */
export interface BootSteps {
  holdInstanceLock: typeof holdInstanceLock;
  openDb: typeof openDb;
  loadVapid: typeof loadVapid;
}

export interface RunningServer {
  url: string;
  port: number;
  deps: AppDeps;
  mailer: Mailer;
  /** Registered routes (method and path), for the coverage script. */
  routes: { method: string; path: string }[];
  /** The agent runtime itself: tests run its sweep by hand (`tick`, their timer is off), and restart or stop it. */
  runtime: AgentRuntime;
  stop(): Promise<void>;
}

/** What undoes each resource already acquired at boot, in the order it was acquired. */
type Undo = (() => unknown)[];

/**
 * Undoes in the reverse order of acquisition. Every step runs even if an earlier one fails; the first error
 * is thrown at the end. It is the server's `stop()` and also the undo of a boot that failed halfway.
 */
async function undoAll(undo: Undo): Promise<void> {
  let first: { err: unknown } | null = null;
  for (const step of undo.splice(0).reverse()) {
    try {
      await step();
    } catch (err) {
      first ??= { err };
    }
  }
  if (first) throw first.err;
}

/**
 * Starts the server. If a step fails halfway (port in use, migration, VAPID keys), what already came up is
 * undone (instance lock, database, listener) and the original error is the one thrown.
 */
export async function startServer(opts: StartOptions): Promise<RunningServer> {
  const undo: Undo = [];
  try {
    return await boot(opts, undo);
  } catch (err) {
    await undoAll(undo).catch((cleanupErr: unknown) =>
      log.error("server.boot_cleanup_failed", { err: cleanupErr }),
    );
    throw err;
  }
}

async function boot(opts: StartOptions, undo: Undo): Promise<RunningServer> {
  const { config } = opts;
  const steps: BootSteps = { holdInstanceLock, openDb, loadVapid, ...opts.steps };
  // Single instance on Postgres: the lock comes before the migration and before runtime.start(), which
  // marks every active run in the database as failed. On PGlite the database belongs to the process.
  const lock =
    config.db.kind === "postgres"
      ? await steps.holdInstanceLock(
          config.db.url,
          opts.onInstanceLockLost ?? (() => log.error("server.instance_lock_lost")),
        )
      : null;
  if (lock) undo.push(() => lock.release());
  const opened = await steps.openDb(config.db);
  undo.push(() => opened.close());
  const mailer = createMailer(config.mail, opts.memoryMail);
  const hub = new Hub();
  let handler: (req: Request, srv: Bun.Server<SocketData>) => Response | Promise<Response> = () =>
    new Response("starting", { status: 503 });

  const runnersHub = new RunnerHub();
  // After the listener's stop in the undo (its close handlers queue the runners' last transitions) and before
  // the database closes: those transitions run to the end.
  undo.push(() => runnersHub.settled());
  // The wiki editor (Milkdown without a browser) comes up before accepting connections.
  await wikiMarkdown();
  // The sockets answer only once the deps exist; until then an upgrade gets the 503 of `handler`.
  let depsRef: AppDeps | null = null;
  let origins: string[] = [];
  const collab = createWikiCollab(
    () => {
      if (!depsRef) throw new Error("server not started");
      return depsRef;
    },
    { idlePublishMs: opts.wikiIdlePublishMs, debounceMs: opts.wikiDebounceMs },
  );
  const whiteboard = createWhiteboardCollab(() => {
    if (!depsRef) throw new Error("server not started");
    return depsRef;
  });
  type SocketData = BrowserSocketData | RunnerSocketData | CollabSocketData | WhiteboardSocketData;
  const isRunner = (ws: Bun.ServerWebSocket<SocketData>): ws is Bun.ServerWebSocket<RunnerSocketData> =>
    ws.data.kind === "runner";
  const isBrowser = (ws: Bun.ServerWebSocket<SocketData>): ws is BrowserSocket => ws.data.kind === "browser";
  const isWiki = (ws: Bun.ServerWebSocket<SocketData>): ws is Bun.ServerWebSocket<CollabSocketData> =>
    ws.data.kind === "wiki";
  const isWhiteboard = (
    ws: Bun.ServerWebSocket<SocketData>,
  ): ws is Bun.ServerWebSocket<WhiteboardSocketData> => ws.data.kind === "whiteboard";
  const upgradeRequired = () =>
    Response.json(errorBody("upgrade_required", "Use WebSocket"), { status: 426 });

  // The stop admits no new request or upgrade, and waits for the handlers already admitted before the wiki,
  // the background work and the database close under them.
  let closing = false;
  // The answer to what the stop doesn't admit, also after a check awaited at an upgrade (the stop may begin
  // during it).
  const stoppingResponse = () =>
    Response.json(errorBody("unavailable", "The server is stopping"), { status: 503 });
  const admitted = new Set<Promise<unknown>>();
  async function serve(req: Request, srv: Bun.Server<SocketData>): Promise<Response | undefined> {
    const path = new URL(req.url).pathname;
    // Large bodies (Drive downloads and uploads) get a longer inactivity limit than the rest.
    if (isTransfer(path)) srv.timeout(req, TRANSFER_IDLE_SECONDS);
    // The browser's real time: the session cookie and the origin are checked before the upgrade.
    if (depsRef && path === "/api/v1/realtime") {
      const check = await checkBrowserUpgrade(depsRef, req, origins);
      if (!check.ok) return check.response;
      if (closing) return stoppingResponse();
      if (srv.upgrade(req, { data: check.data })) return undefined;
      return upgradeRequired();
    }
    // The paired runners: the authentication is the `hello` with the session, inside the socket.
    if (depsRef && path === "/api/v1/runners/connect") {
      if (srv.upgrade(req, { data: runnerSocketData() })) return undefined;
      return upgradeRequired();
    }
    // The live wiki: the session cookie, the origin, the membership and the connection caps before the upgrade.
    if (depsRef && path === COLLAB_PATH) {
      const check = await collab.upgrade(req, origins);
      if (!check.ok) return check.response;
      if (closing) return stoppingResponse();
      if (srv.upgrade(req, { data: check.data })) return undefined;
      return upgradeRequired();
    }
    // Collaborative Excalidraw whiteboards: session cookie, origin, membership, and Drive file ACL before upgrade.
    if (depsRef && path === WHITEBOARD_COLLAB_PATH) {
      const check = await whiteboard.upgrade(req, origins);
      if (!check.ok) return check.response;
      if (closing) return stoppingResponse();
      if (srv.upgrade(req, { data: check.data })) return undefined;
      return upgradeRequired();
    }
    return handler(req, srv);
  }

  const server = Bun.serve<SocketData>({
    port: config.port,
    ...(opts.idleTimeoutSeconds !== undefined ? { idleTimeout: opts.idleTimeoutSeconds } : {}),
    fetch(req, srv) {
      if (closing) return stoppingResponse();
      const answer = serve(req, srv);
      const done = () => admitted.delete(answer);
      admitted.add(answer);
      answer.then(done, done);
      return answer;
    },
    websocket: {
      // The biggest frame any side may send (a runner's live view frame); each handler has its own limit.
      maxPayloadLength: Math.max(8 * 1024 * 1024, WIKI_MAX_FRAME, WHITEBOARD_MAX_FRAME),
      open(ws) {
        if (isWiki(ws)) return collab.socket.open(ws);
        if (isWhiteboard(ws)) return whiteboard.socket.open(ws);
        if (!depsRef) return;
        if (isRunner(ws)) runnerOpen(depsRef, ws);
        else if (isBrowser(ws)) browserOpen(depsRef, ws);
      },
      async message(ws, raw) {
        if (isWiki(ws)) {
          // The wiki's own frame cap: a larger frame never reaches the live session.
          if ((typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength) > WIKI_MAX_FRAME)
            return ws.close(1009, "frame too large");
          return collab.socket.message(ws, raw);
        }
        if (isWhiteboard(ws)) {
          if ((typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength) > WHITEBOARD_MAX_FRAME)
            return ws.close(1009, "frame too large");
          return whiteboard.socket.message(ws, raw);
        }
        if (!depsRef) return;
        try {
          if (isRunner(ws)) await runnerMessage(depsRef, ws, raw);
          else if (isBrowser(ws)) await browserMessage(depsRef, ws, raw);
        } catch (err) {
          log.error("ws.message_failed", { err });
          if (isBrowser(ws)) ws.send(JSON.stringify({ type: "error", code: "internal" }));
        }
      },
      close(ws, code, reason) {
        if (isWiki(ws)) return collab.socket.close(ws, code, reason);
        if (isWhiteboard(ws)) return whiteboard.socket.close(ws);
        if (!depsRef) return;
        if (isRunner(ws)) {
          const deps = depsRef;
          void runnerClose(deps, ws).catch((err) => log.error("runner.close_failed", { err }));
        } else if (isBrowser(ws)) browserClose(depsRef, ws);
      },
    },
  });
  // After the listener in the undo (it runs before the database closes): the browsers' close handlers ran in
  // server.stop and left the live views' stop timers; they go away here.
  undo.push(() => dropAllLiveViews());
  undo.push(() => server.stop(true));
  // Before the listener in the undo (as in stop): closes the runners' connections. Before the listener is
  // up there is no connection to close. Before that, the wiki closes its live sessions, saving the drafts it
  // held in memory (publishing them as versions where it can), while the listener and the database are up.
  undo.push(() => collab.live.close());
  undo.push(() => whiteboard.live.close());
  undo.push(() => runnersHub.closeAll());
  const port = server.port ?? config.port;
  const publicUrl = config.port === 0 ? `http://localhost:${port}` : config.publicUrl;
  const effective: Config = { ...config, port, publicUrl };

  const db = opened.db;
  const localBlobs = config.dataDir === "memory" ? memoryBlobs() : diskBlobs(join(config.dataDir, "blobs"));
  // Drive files go to the workspace's S3 when it configured one; everything else stays local.
  // A bucket call that ends after its deadline is undone as background work (the stop waits for it).
  const blobs = routedBlobs(localBlobs, () => ({
    db,
    authSecret: effective.authSecret,
    allowPrivateNetworks: effective.integrations.allowPrivateNetworks,
    allowPlaintext: effective.integrations.allowPlaintext,
    track: (work, what) => deps.runtime.track(work, what),
    now,
  }));
  const now = opts.now ?? (() => new Date());
  // Closed sign-up still accepts the installation's first user and whoever has a pending invite. The first
  // user's place (signup-queue.ts) lets one sign-up section at a time become it; an invite doesn't need it.
  const signupLimits: SignupQueueLimits = { ...SIGNUP_QUEUE_LIMITS, ...opts.signupQueue };
  const firstUser = new FirstUserPlace(() => now().getTime());
  const signupAllowed = async (email: string, headers: Headers | null): Promise<SignupDecision> => {
    if (effective.signupOpen) return "allow";
    return signupDecision(firstUser, {
      users: async () => (await db.select({ n: count() }).from(schema.users))[0]?.n ?? 0,
      invited: () => hasPendingInvite(deps, email, readInviteCookie(headers)),
    });
  };
  // An INSERT of the first user that the database never answers holds the place: the server doesn't make
  // a way out, but it says so, once per period, and the health check reports it.
  const stopWatch = signupLimits.every(signupLimits.stuckInsertMs, () => {
    const ms = firstUser.insertingForMs();
    if (ms !== null && ms > signupLimits.stuckInsertMs)
      log.error("signup.first_user_insert_waiting", {
        waitingSeconds: Math.floor(ms / 1000),
        message:
          "The first user's account is waiting for the database to answer its INSERT; sign-up stays closed " +
          "until it does. Restarting the server releases the place.",
      });
  });
  undo.push(() => stopWatch());
  origins = [publicUrl, ...(opts.extraOrigins ?? [])];
  const auth = createAuth({
    db,
    config: effective,
    mailer,
    trustedOrigins: origins,
    signupAllowed,
    // A signed-out or revoked session closes at once every socket it opened (the browser's real time and the
    // live wiki) and the interventions it held. This is the one place Better Auth's session end reaches.
    onSessionEnded: async (sessionId) => {
      hub.dropSession(sessionId);
      collab.live.sessionEnded(sessionId);
      whiteboard.live.sessionEnded(sessionId);
      if (depsRef) await revalidateInterventions(depsRef, sessionId);
    },
  });
  // The agent runtime reads the deps when it uses them (the deps also point to it). Its stop is pushed
  // onto `undo` AFTER DBOS launches (below) so LIFO shutdown aborts & drains live runs BEFORE DBOS shuts
  // down and unbinds durable deps, with the database and DBOS pool still open.
  const runtime = new AgentRuntime(() => deps, {
    providerFor: (agent) => providerFor(agent),
    tickEveryMs: opts.tickEveryMs,
  });
  const ledger = postgresLedger(db, PRICES);
  // The process motor answers for each run's sector: its budget, its credentials, its grants (processes/executors).
  const budget = sectorBudget(db);
  const { executors, effects } = processExecutors(() => deps, budget);
  const motor = new ProcessMotor(() => deps, {
    budget,
    // An injected budget answers for launches too.
    ...(opts.processes?.budget ? {} : { budgetForTx: sectorBudget }),
    executors,
    effects,
    ...opts.processes,
  });
  const deps: AppDeps = {
    config: effective,
    db,
    auth,
    mailer,
    blobs,
    localBlobs,
    now,
    hub,
    ledger,
    search: createSearchIndex({ db, config: effective, ledger, now }, opts.fetchExternal),
    sealer: createSealer(effective.authSecret, "credentials"),
    // Every integration fetch checks the destination (and each redirect) against the internal network.
    fetchExternal: guardedFetch(
      opts.fetchExternal ?? fetch,
      effective.integrations.allowPrivateNetworks,
      undefined,
      effective.integrations.allowPlaintext,
    ),
    sql: opts.sql ?? postgresGuardedConnector,
    runners: runnersHub,
    cloud: opts.cloud ?? (await cloudProviderFor(effective)),
    // Push goes only to known push service hosts (push.ts), without redirects: it doesn't go through
    // guardedFetch, which would resolve DNS to check for a private network.
    push: webPushSender(await steps.loadVapid(effective), opts.fetchExternal ?? fetch),
    // Google Calendar: Google's fixed addresses, without guardedFetch (as push above).
    google: effective.social.google
      ? createGoogleCalendarApi(effective.social.google, opts.fetchExternal ?? fetch, now)
      : null,
    runtime: opts.runtime ? opts.runtime(runtime.port()) : runtime.port(),
    testModelFor: (workspaceId) => testModelCheck(deps, workspaceId, opts.forceFakeModels === true),
    wikiLive: collab.live,
    whiteboardLive: whiteboard.live,
    assignmentEngine: createEngine(
      () => deps,
      opts.engine ?? (effective.db.kind === "postgres" ? "dbos" : "local"),
      {
        url: effective.db.kind === "postgres" ? effective.db.url : null,
        version: effective.durable.version,
        poolSize: effective.durable.poolSize,
      },
    ),
    ...(opts.assignmentVerifier ? { assignmentVerifier: opts.assignmentVerifier } : {}),
    processes: motor,
  };
  const lookup = createProviderLookup(deps, {
    forceFake: opts.forceFakeModels,
    baseUrls: opts.modelBaseUrls,
  });
  const injected = opts.modelProvider;
  const providerFor: typeof lookup = injected ? async () => injected : lookup;
  await revalidateBrowsers(deps);
  // A session that expires, or a membership or channel lost outside this server's routes, is caught here. It
  // comes before the recalculations so that their halt is the first step of the stop, in the same tick.
  let sweeping: Promise<void> | null = null;
  const sweep = setInterval(() => {
    sweeping ??= revalidateBrowsers(deps)
      .catch((err) => log.warn("ws.revalidate_failed", { err }))
      .finally(() => {
        sweeping = null;
      });
  }, REVALIDATE_MS);
  sweep.unref?.();
  undo.push(async () => {
    clearInterval(sweep);
    // A sweep may be awaiting an RPC slot: cancel the hub before waiting, with the database still open.
    runnersHub.closeAll();
    await sweeping;
  });
  // The vector leg only with an embedder and pgvector in the database; without them the search is lexical
  // and by name. It acquires nothing, so there is nothing to undo.
  if (effective.search.embedder.kind !== "off") await deps.search.ensureVector();
  await backfillSearch(deps);
  let stopped = false;
  let work = Promise.resolve();
  let timer = setTimeout(cycle, opts.fileServicesMs ?? 60_000);
  function cycle() {
    work = (async () => {
      for (const run of [
        expireUploads,
        purgeTrash,
        purgeWikiTrash,
        extractPending,
        backfillSearch,
        searchTick,
      ]) {
        try {
          await run(deps);
        } catch (err) {
          log.error("server.file_service_failed", { service: run.name, err });
        }
      }
      if (!stopped) timer = setTimeout(cycle, opts.fileServicesMs ?? 60_000);
    })();
  }
  undo.push(async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  });
  // Boot order:
  // 1. Fail interrupted in-memory agent runs before DBOS or any recovery inspects `runs`.
  await runtime.cleanupInterruptedRuns();
  // 2. Only the server that owns DBOS registers durable workflows and binds live deps before DBOS launches
  //    so a local server in the same process never overwrites or clears an active DBOS owner's deps.
  //    The process motor binds itself here too: DBOS resumes pending `proc:` workflows during its launch.
  if (deps.assignmentEngine.kind === "dbos") {
    registerDebateWorkflow();
    registerRoutineWorkflow();
    motor.register();
    const unbindDurable = bindDurableDeps(() => deps);
    undo.push(unbindDurable);
  }
  // 3. Register assignmentEngine.stop() then runtime.stop() BEFORE assignmentEngine.start() so both
  //    normal LIFO shutdown and boot-failure unwind drain live runs before DBOS.shutdown() and unbindDurable.
  //    Launch DBOS (via assignmentEngine on Postgres) BEFORE debate/routine/background recovery starts so
  //    DBOS owns recovery of its workflows and legacy recovery skips DBOS-owned rows (one recovery owner).
  undo.push(() => deps.assignmentEngine.stop());
  undo.push(() => runtime.stop());
  await deps.assignmentEngine.start();
  // 4. Once DBOS is up: the motor registers its step queue and recovers open runs, routines start processes
  //    through it, and the domain event bus delivers. Their stops run in reverse (bus, motor) before runtime.stop()
  //    and DBOS.shutdown().
  bindRoutineProcessLaunch(deps, motor);
  undo.push(() => bindRoutineProcessLaunch(deps, null));
  undo.push(() => motor.stop());
  await motor.start();
  const bus = new DomainEventBus(db);
  for (const sub of serverSubscribers(deps, motor)) bus.subscribe(sub);
  undo.push(() => bus.stop());
  bus.start();
  // The desk's customer turns: the sector's FAQ package, its budget and the workspace's model (the injected one in
  //    tests). Its stop aborts the turns in flight before the bus and the motor stop.
  bindDeskRuntime(deps, {
    faq: faqCompiler(deps),
    sectorBudget: budget,
    model: {
      async resolve({ workspaceId }) {
        const provider = await providerFor({ workspaceId, credentialId: null });
        if ("error" in provider) return { error: provider.error };
        return {
          provider,
          model: utilityModel(provider.kind, DEFAULT_MODEL),
          test: provider.kind === "fake",
        };
      },
    },
  });
  undo.push(async () => {
    await stopDeskRuntime(deps);
    bindDeskRuntime(deps, null);
  });
  // 5. Resume legacy/background services and start the periodic tick sweep.
  await runtime.startBackground();
  undo.push(() => stopRecalcs(deps));
  await resumeRecalcs(deps);
  const app = createApp(deps, { firstUser, signupQueue: signupLimits });
  handler = (req, srv) => app.fetch(req, { remoteAddress: srv.requestIP(req)?.address ?? null });
  depsRef = deps;
  log.info("server.started", { url: publicUrl, db: opened.kind });

  // The first step of the stop, in the tick it starts: no new request or upgrade, and the recalculations halt
  // before their next batch. Then the admitted handlers end (a runner call they await fails).
  undo.push(async () => {
    closing = true;
    const halting = stopRecalcs(deps);
    runnersHub.closeAll();
    while (admitted.size > 0) await Promise.allSettled([...admitted]);
    await halting;
  });
  // Every stop, at once or later, gets the same shutdown: it ends (or fails) once for all of them.
  let stopping: Promise<void> | null = null;
  return {
    url: publicUrl,
    port,
    deps,
    mailer,
    routes: app.routes.map((r) => ({ method: r.method, path: r.path })),
    runtime,
    stop: () => {
      stopping ??= undoAll(undo);
      return stopping;
    },
  };
}

/** An invitation token as the server makes them (base64url), with room to spare; anything else is not one. */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The invitation token the invite page leaves in a cookie, or null. The cookie comes from outside: a value
 * that doesn't decode, is too long or isn't a token counts as absent (and is never logged).
 */
function readInviteCookie(headers: Headers | null): string | null {
  const raw = headers?.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== INVITE_COOKIE) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
    return INVITE_TOKEN.test(value) ? value : null;
  }
  return null;
}
