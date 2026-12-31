import { join } from "node:path";
import { diskBlobs, memoryBlobs } from "@vanr/engine/blobs";
import { openDb, schema } from "@vanr/engine/db";
import type { PiProviderKind } from "@vanr/engine/models/pi-provider";
import { PRICES } from "@vanr/engine/models/prices";
import type { ModelProvider } from "@vanr/engine/models/types";
import { createSealer } from "@vanr/engine/seal";
import { count } from "drizzle-orm";
import postgres from "postgres";
import { createApp, type ReadinessState } from "./app";
import { createEngine } from "./assignments/motor";
import type { Verifier } from "./assignments/verify";
import { createAuth, type PasswordHasher, type SignupDecision } from "./auth";
import { resumeRecalcs, stopRecalcs } from "./bases/write";
import { createPostgresLeaderElector, createSingleLeaderElector, type LeaderRole } from "./cluster/leader";
import type { Config } from "./config";
import type { AppDeps, RuntimePort } from "./context";
import { registerDebateWorkflow } from "./debates";
import { onCredentialRotatedOrRevoked } from "./desk/health";
import { purgeTrash } from "./drive/drive";
import { extractPending } from "./drive/extract";
import { bindDurableDeps } from "./durable";
import { DomainEventBus } from "./events/bus";
import { serverSubscribers } from "./events/subscribers";
import { errorBody } from "./http";
import { executorLockKey, holdInstanceLock } from "./instance-lock";
import { bindDeskRuntime, stopDeskRuntime } from "./integrations/desk-compiler";
import { createGoogleCalendarApi } from "./integrations/google-calendar";
import { guardedFetch } from "./integrations/net";
import { type GuardedConnector, postgresGuardedConnector } from "./integrations/sql-identity";
import { routedBlobs } from "./integrations/storage";
import { log } from "./logger";
import { createMailer, type Mailer } from "./mailer";
import { metrics } from "./metrics";
import { createProviderLookup, testModelCheck } from "./models";
import { loadVapid, webPushSender } from "./notify/push";
import { createSectorBrowserPort } from "./processes/browser-runner-port";
import { processExecutors } from "./processes/executors";
import { ProcessMotor, type ProcessMotorOptions } from "./processes/motor";
import { createProcessBrowserResumeHandler } from "./processes/motor-browser";
import { type AsyncRateLimitStore, createPostgresRateLimitStore } from "./rate-limit";
import { createPostgresNotifyBroker, type RealtimeBroker } from "./realtime/broker";
import {
  browserClose,
  browserMessage,
  browserOpen,
  canDeliverToSocket,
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
import { AgentRuntime, type ProviderLookup } from "./runtime/runtime";
import { backfillSearch, createSearchIndex, searchTick } from "./search-index";
import { sectorBudget } from "./sectors";
import { FirstUserPlace, SIGNUP_QUEUE_LIMITS, type SignupQueueLimits, signupDecision } from "./signup-queue";
import { postgresLedger } from "./usage-ledger";
import {
  COLLAB_PATH,
  type CollabSocketData,
  createWikiCollab,
  MAX_FRAME as WIKI_MAX_FRAME,
} from "./wiki/collab";
import { wikiMarkdown } from "./wiki/md";
import { faqCompiler } from "./wiki/official";
import {
  createWhiteboardCollab,
  WHITEBOARD_COLLAB_PATH,
  WHITEBOARD_MAX_FRAME,
  type WhiteboardSocketData,
} from "./wiki/whiteboard-collab";
import { purgeWikiTrash } from "./wiki/wiki";

interface StartOptions {
  config: Config;
  memoryMail?: boolean;
  extraOrigins?: string[];
  now?: () => Date;
  fetchExternal?: typeof fetch;
  sql?: GuardedConnector;
  forceFakeModels?: boolean;
  onInstanceLockLost?: () => void;
  signupQueue?: Partial<SignupQueueLimits>;
  idleTimeoutSeconds?: number;
  steps?: Partial<BootSteps>;
  fileServicesMs?: number;
  wikiIdlePublishMs?: number;
  wikiDebounceMs?: number;
  engine?: "dbos" | "local";
  assignmentVerifier?: Verifier;
  runtime?: (port: RuntimePort) => RuntimePort;
  modelProvider?: ModelProvider;
  modelBaseUrls?: Partial<Record<PiProviderKind, string>>;
  cloud?: ComputerProvider;
  tickEveryMs?: number;
  processes?: Partial<ProcessMotorOptions>;
  password?: PasswordHasher;
}

export interface BootSteps {
  holdInstanceLock: typeof holdInstanceLock;
  openDb: typeof openDb;
  loadVapid: typeof loadVapid;
  createLeaderElector?: typeof createPostgresLeaderElector;
  createRealtimeBroker?: (url: string) => Promise<RealtimeBroker>;
  createRateLimitStore?: (url: string) => Promise<{ store: AsyncRateLimitStore; close(): Promise<void> }>;
}

export async function runLeaderServices(
  services: readonly { name: string; run: () => Promise<unknown> }[],
  shouldContinue: () => boolean,
  onError: (service: string, err: unknown) => void,
): Promise<void> {
  for (const svc of services) {
    if (!shouldContinue()) break;
    try {
      await svc.run();
    } catch (err) {
      onError(svc.name, err);
    }
  }
}

export interface RunningServer {
  url: string;
  port: number;
  deps: AppDeps;
  mailer: Mailer;
  routes: { method: string; path: string }[];
  runtime: AgentRuntime;
  role?: () => LeaderRole;
  stop(): Promise<void>;
}

type Undo = (() => unknown)[];

/** Runs undo steps in LIFO order even after earlier errors; rethrows the first error. */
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

async function defaultCreateRateLimitStore(
  url: string,
): Promise<{ store: AsyncRateLimitStore; close(): Promise<void> }> {
  const sql = postgres(url, {
    max: 4,
    onnotice: () => {},
    connection: { application_name: "vanr_rate_limit" },
  });
  try {
    const store = createPostgresRateLimitStore(sql);
    await store.ensureTable();
    return {
      store,
      close: () => sql.end({ timeout: 5 }),
    };
  } catch (err) {
    await sql.end({ timeout: 5 }).catch(() => {});
    throw err;
  }
}

async function boot(opts: StartOptions, undo: Undo): Promise<RunningServer> {
  const { config } = opts;
  const steps: BootSteps = { holdInstanceLock, openDb, loadVapid, ...opts.steps };
  const onInstanceLockLost = opts.onInstanceLockLost ?? (() => log.error("server.instance_lock_lost"));
  const lock =
    config.db.kind === "postgres"
      ? await steps.holdInstanceLock(config.db.url, onInstanceLockLost, {
          mode: config.cluster.mode === "cluster" ? "shared" : "exclusive",
          ...(config.cluster.mode === "cluster" ? { durableVersion: config.durable.version } : {}),
          waitMs: config.cluster.instanceLockWaitMs,
          onWaiting: (info) => log.info("server.instance_lock_waiting", info),
        })
      : null;
  if (lock) undo.push(() => lock.release());
  const executorLock =
    config.db.kind === "postgres" && config.cluster.mode === "cluster" && config.cluster.instanceId
      ? await steps.holdInstanceLock(config.db.url, onInstanceLockLost, {
          lockKey: executorLockKey(config.cluster.instanceId),
          mode: "exclusive",
          applicationName: "vanr_executor",
          waitMs: config.cluster.instanceLockWaitMs,
          onWaiting: (info) => log.info("server.executor_lock_waiting", info),
        })
      : null;
  if (executorLock) undo.push(() => executorLock.release());
  const opened = await steps.openDb(config.db);
  undo.push(() => opened.close());
  if (config.cluster.mode === "cluster" && !config.signupOpen) {
    const [row] = await opened.db.select({ n: count() }).from(schema.users);
    if ((row?.n ?? 0) === 0) {
      throw new Error(
        "INSTANCE_MODE=cluster with SIGNUP_OPEN=false requires at least one existing user; " +
          "bootstrap the first user in single mode or enable SIGNUP_OPEN=true.",
      );
    }
  }
  const rateLimitResource =
    config.db.kind === "postgres" && config.cluster.mode === "cluster"
      ? await (steps.createRateLimitStore ?? defaultCreateRateLimitStore)(config.db.url)
      : null;
  if (rateLimitResource) undo.push(() => rateLimitResource.close());
  const elector =
    config.db.kind === "postgres" && config.cluster.mode === "cluster"
      ? (steps.createLeaderElector ?? createPostgresLeaderElector)({ url: config.db.url })
      : createSingleLeaderElector();
  elector.onChange((role) => log.info("server.leader_role_changed", { role }));
  undo.push(() => elector.stop());
  await elector.start();
  const broker =
    config.db.kind === "postgres" && config.cluster.realtimeBroker === "postgres"
      ? await (steps.createRealtimeBroker ?? ((url: string) => createPostgresNotifyBroker({ url })))(
          config.db.url,
        )
      : null;
  if (broker) undo.push(() => broker.close());
  const mailer = createMailer(config.mail, opts.memoryMail);
  let depsRef: AppDeps | null = null;
  const hub =
    broker || config.cluster.mode === "cluster"
      ? new Hub({
          ...(broker ? { broker } : {}),
          authorizeDelivery: (ws, target) => (depsRef ? canDeliverToSocket(depsRef, ws, target) : false),
        })
      : new Hub();
  undo.push(() => hub.close());
  let readinessState: ReadinessState = "starting";
  let handler: (req: Request, srv: Bun.Server<SocketData>) => Response | Promise<Response> = (req) => {
    if (new URL(req.url).pathname === "/api/v1/ready") {
      return Response.json(
        { ready: false, reason: "starting", role: "stopped", database: "skipped" },
        { status: 503 },
      );
    }
    return new Response("starting", { status: 503 });
  };

  const runnersHub = new RunnerHub();
  // Drain runner transitions after listener stops and before DB closes.
  undo.push(() => runnersHub.settled());
  await wikiMarkdown();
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

  // Reject new requests/upgrades and drain admitted handlers before closing resources.
  let closing = false;
  const stoppingResponse = () =>
    Response.json(errorBody("unavailable", "The server is stopping"), { status: 503 });
  const admitted = new Set<Promise<unknown>>();
  async function serve(req: Request, srv: Bun.Server<SocketData>): Promise<Response | undefined> {
    const path = new URL(req.url).pathname;
    if (isTransfer(path)) srv.timeout(req, TRANSFER_IDLE_SECONDS);
    if (depsRef && path === "/api/v1/realtime") {
      const check = await checkBrowserUpgrade(depsRef, req, origins);
      if (!check.ok) return check.response;
      if (closing) return stoppingResponse();
      if (srv.upgrade(req, { data: check.data })) return undefined;
      return upgradeRequired();
    }
    if (depsRef && path === "/api/v1/runners/connect") {
      if (srv.upgrade(req, { data: runnerSocketData() })) return undefined;
      return upgradeRequired();
    }
    if (depsRef && path === COLLAB_PATH) {
      const check = await collab.upgrade(req, origins);
      if (!check.ok) return check.response;
      if (closing) return stoppingResponse();
      if (srv.upgrade(req, { data: check.data })) return undefined;
      return upgradeRequired();
    }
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
  // Drop live-view timers after listener stops and before DB closes.
  undo.push(() => dropAllLiveViews());
  undo.push(() => server.stop(true));
  // Close wiki live sessions (saving drafts) before listener/DB teardown.
  undo.push(() => collab.live.close());
  undo.push(() => whiteboard.live.close());
  undo.push(() => runnersHub.closeAll());
  const port = server.port ?? config.port;
  const publicUrl = config.port === 0 ? `http://localhost:${port}` : config.publicUrl;
  const effective: Config = { ...config, port, publicUrl };

  const db = opened.db;
  const localBlobs = config.dataDir === "memory" ? memoryBlobs() : diskBlobs(join(config.dataDir, "blobs"));
  const blobs = routedBlobs(localBlobs, () => ({
    db,
    authSecret: effective.authSecret,
    allowPrivateNetworks: effective.integrations.allowPrivateNetworks,
    allowPlaintext: effective.integrations.allowPlaintext,
    track: (work, what) => deps.runtime.track(work, what),
    now,
  }));
  const now = opts.now ?? (() => new Date());
  const signupLimits: SignupQueueLimits = { ...SIGNUP_QUEUE_LIMITS, ...opts.signupQueue };
  const firstUser = new FirstUserPlace(() => now().getTime());
  const signupAllowed = async (email: string, headers: Headers | null): Promise<SignupDecision> => {
    if (effective.signupOpen) return "allow";
    return signupDecision(firstUser, {
      users: async () => (await db.select({ n: count() }).from(schema.users))[0]?.n ?? 0,
      invited: () => hasPendingInvite(deps, email, readInviteCookie(headers)),
    });
  };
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
    password: opts.password,
    // Revoked/signed-out sessions immediately close realtime, wiki sockets, and active interventions.
    onSessionEnded: async (sessionId) => {
      await hub.dropSession(sessionId);
      collab.live.sessionEnded(sessionId);
      whiteboard.live.sessionEnded(sessionId);
      if (depsRef) await revalidateInterventions(depsRef, sessionId);
    },
  });
  // LIFO shutdown must drain live runs before DBOS shuts down and unbinds durable deps.
  const runtime = new AgentRuntime(() => deps, {
    providerFor: (agent) => providerFor(agent),
    tickEveryMs: opts.tickEveryMs,
  });
  const ledger = postgresLedger(db, PRICES);
  const budget = sectorBudget(db);
  const sectorBrowser = createSectorBrowserPort({
    db,
    runners: runnersHub,
    now,
    blobs,
    onInterventionResumed: createProcessBrowserResumeHandler(() => deps, {
      wakeRun: (runId) => motor.wake(runId, "decision"),
      getConfig: () => motor.motorConfig(),
    }),
  });
  const { executors, effects } = processExecutors(() => deps, budget);
  const motor = new ProcessMotor(() => deps, {
    budget,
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
    fetchExternal: guardedFetch(
      opts.fetchExternal ?? fetch,
      effective.integrations.allowPrivateNetworks,
      undefined,
      effective.integrations.allowPlaintext,
    ),
    sql: opts.sql ?? postgresGuardedConnector,
    runners: runnersHub,
    cloud: opts.cloud ?? (await cloudProviderFor(effective)),
    // Push hits only validated push hosts without redirects (bypasses guardedFetch DNS check).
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
        ...(effective.cluster.mode === "cluster" && effective.cluster.instanceId
          ? { executorId: effective.cluster.instanceId }
          : {}),
      },
    ),
    ...(opts.assignmentVerifier ? { assignmentVerifier: opts.assignmentVerifier } : {}),
    processes: motor,
    sectorBrowser,
    ...(rateLimitResource ? { rateLimitStore: rateLimitResource.store } : {}),
  };
  const lookup = createProviderLookup(deps, {
    forceFake: opts.forceFakeModels,
    baseUrls: opts.modelBaseUrls,
  });
  deps.evictCredential = (credentialId) => {
    lookup.evict(credentialId);
    deps.runtime.track(onCredentialRotatedOrRevoked(deps, credentialId), "desk.credential_health");
  };
  const injected = opts.modelProvider;
  const providerFor: ProviderLookup = injected ? async () => injected : lookup;
  await revalidateBrowsers(deps);
  // Revalidate sockets before recalculations so stop halts them first in the same tick.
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
  if (effective.search.embedder.kind !== "off") await deps.search.ensureVector();
  if (elector.isLeader()) await backfillSearch(deps);
  let stopped = false;
  let work = Promise.resolve();
  let timer = setTimeout(cycle, opts.fileServicesMs ?? 60_000);
  const fileServices = [
    { name: "expireUploads", run: () => expireUploads(deps) },
    { name: "purgeTrash", run: () => purgeTrash(deps) },
    { name: "purgeWikiTrash", run: () => purgeWikiTrash(deps) },
    { name: "extractPending", run: () => extractPending(deps) },
    { name: "backfillSearch", run: () => backfillSearch(deps) },
    { name: "searchTick", run: () => searchTick(deps) },
    { name: "expireProcessBrowserInterventions", run: () => sectorBrowser.expireInterventions() },
  ];
  function cycle() {
    work = (async () => {
      await runLeaderServices(
        fileServices,
        () => !stopped && elector.isLeader(),
        (service, err) => log.error("server.file_service_failed", { service, err }),
      );
      if (!stopped) timer = setTimeout(cycle, opts.fileServicesMs ?? 60_000);
    })();
  }
  undo.push(async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  });
  if (config.cluster.mode === "single") {
    await runtime.cleanupInterruptedRuns();
  }
  // 2. Only the DBOS owner registers workflows and binds durable deps before launch.
  if (deps.assignmentEngine.kind === "dbos") {
    registerDebateWorkflow();
    registerRoutineWorkflow();
    motor.register();
    const unbindDurable = bindDurableDeps(() => deps);
    undo.push(unbindDurable);
  }
  // 3. Register engine stop then runtime stop before launch so LIFO drains runs before DBOS shutdown.
  undo.push(() => deps.assignmentEngine.stop());
  undo.push(() => runtime.stop());
  await deps.assignmentEngine.start();
  // 4. Launch motor and event bus after DBOS; LIFO stops bus/motor before runtime and DBOS.
  bindRoutineProcessLaunch(deps, motor);
  undo.push(() => bindRoutineProcessLaunch(deps, null));
  undo.push(() => motor.stop());
  await motor.start();
  const bus = new DomainEventBus(db);
  for (const sub of serverSubscribers(deps, motor)) bus.subscribe(sub);
  undo.push(() => bus.stop());
  bus.start();
  // Desk stop aborts in-flight turns before bus and motor stop.
  bindDeskRuntime(deps, { faq: faqCompiler(deps), sectorBudget: budget });
  undo.push(async () => {
    await stopDeskRuntime(deps);
    bindDeskRuntime(deps, null);
  });
  await runtime.startBackground({ skipGlobalRecovery: config.cluster.mode === "cluster" });
  undo.push(() => stopRecalcs(deps));
  await resumeRecalcs(deps);
  const app = createApp(deps, {
    firstUser,
    signupQueue: signupLimits,
    readiness: () => ({ state: readinessState, role: elector.role() }),
    metrics,
  });
  handler = (req, srv) => app.fetch(req, { remoteAddress: srv.requestIP(req)?.address ?? null });
  depsRef = deps;
  readinessState = "ready";
  log.info("server.started", { url: publicUrl, db: opened.kind, mode: config.cluster.mode });

  undo.push(async () => {
    readinessState = "draining";
    if (config.cluster.drainGraceMs > 0) await Bun.sleep(config.cluster.drainGraceMs);
    closing = true;
    const halting = stopRecalcs(deps);
    runnersHub.closeAll();
    try {
      while (admitted.size > 0) await Promise.allSettled([...admitted]);
      await halting;
    } finally {
      readinessState = "stopped";
    }
  });
  let stopping: Promise<void> | null = null;
  return {
    url: publicUrl,
    port,
    deps,
    mailer,
    routes: app.routes.map((r) => ({ method: r.method, path: r.path })),
    runtime,
    role: () => elector.role(),
    stop: () => {
      stopping ??= undoAll(undo);
      return stopping;
    },
  };
}

const INVITE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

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
